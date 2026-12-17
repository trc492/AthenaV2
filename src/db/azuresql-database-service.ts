import { ScoutingError } from "@/lib/server/scouting-service";
import { sqlUsers } from "./sql-users";
import { sqlGuestLinks } from "./sql-guest-links";
import { transferCorrections, type EntryTransfer, type GuestLinkRecord } from "@/lib/types";
import {
  DatabaseService,
  PitEntry,
  MatchEntry,
  CustomEvent,
  AzureSqlConfig,
  PitEntryRow,
  MatchEntryRow,
  CustomEventRow,
  CompetitionType,
  Picklist,
  PicklistEntry,
  PicklistNote,
  ScheduleAssignmentChange,
  ScheduleAssignmentScope,
  ScheduleAssignmentRecord,
  PicklistRow,
  PicklistEntryRow,
  PicklistNoteRow,
} from "@/lib/types";

import type { config as MssqlConfig } from "mssql";

import {
  getDriverErrorNumber,
  getErrorMessage,
  parseStringArray,
} from "./row-parsing";
import {
  toCustomEvent,
  toMatchEntry,
  toPicklist,
  toPicklistEntry,
  toPicklistNote,
  toPitEntry,
} from "./row-mappers";

/** Bump whenever initializeTables() changes so existing databases re-run it once. */
const SCHEMA_VERSION = 4;

/** An edit that moves an entry onto another entry's team/match slot hits the unique constraint. */
function rethrowDuplicateEdit(error: unknown): never {
  if ([2601, 2627].includes(getDriverErrorNumber(error) ?? 0)) throw new ScoutingError(409, "Another scouting entry already exists for that team and match at this event");
  throw error;
}

export class AzureSqlDatabaseService implements DatabaseService {
  readonly users = sqlUsers(this.query.bind(this), "azuresql");
  private pool: import("mssql").ConnectionPool | null = null;
  private connecting: Promise<import("mssql").ConnectionPool> | null = null;
  private config: AzureSqlConfig;
  private tokenExpiresAt: Date | null = null;

  constructor(config: AzureSqlConfig) {
    this.config = config;
  }

  public async getPool(): Promise<import("mssql").ConnectionPool> {
    // Check if we need to refresh the token for managed identity
    if (this.pool && this.config.useManagedIdentity && this.isTokenExpired()) {
      console.log("Azure SQL token expired, refreshing connection pool...");
      await this.closePool();
    }

    if (this.pool) {
      return this.pool;
    }

    // Concurrent cold-start requests share one connection and schema check.
    this.connecting ??= this.connect().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async connect(): Promise<import("mssql").ConnectionPool> {
    const mssql = await import("mssql");
    let config: MssqlConfig | string;

    if (this.config.connectionString) {
      config = this.config.connectionString;
    } else if (this.config.useManagedIdentity) {
      // Use managed identity authentication
      const { DefaultAzureCredential } = await import("@azure/identity");
      const credential = new DefaultAzureCredential();
      const token = await credential.getToken(
        "https://database.windows.net/.default",
      );

      if (!this.config.server || !this.config.database) {
        throw new Error(
          "Server and database are required for managed identity authentication",
        );
      }

      // Store token expiration time (subtract 5 minutes for safety buffer)
      this.tokenExpiresAt = new Date(token.expiresOnTimestamp - 300000);
      console.log(
        "Azure SQL: New token acquired, expires at:",
        this.tokenExpiresAt,
      );

      config = {
        server: this.config.server,
        database: this.config.database,
        options: {
          encrypt: true,
          trustServerCertificate: false,
        },
        authentication: {
          type: "azure-active-directory-access-token",
          options: {
            token: token.token,
          },
        },
      };
    } else {
      if (!this.config.server || !this.config.database) {
        throw new Error(
          "Server and database are required for username/password authentication",
        );
      }

      config = {
        server: this.config.server,
        database: this.config.database,
        user: this.config.user,
        password: this.config.password,
        options: {
          encrypt: true,
          trustServerCertificate: false,
        },
      };
    }

    // A pool per service instance: mssql.connect() returns one global pool and
    // ignores the configuration of every call after the first.
    const pool =
      typeof config === "string"
        ? new mssql.ConnectionPool(config)
        : new mssql.ConnectionPool(config);
    try {
      await pool.connect();
      console.log("Azure SQL: Connection pool created successfully");
      // Publish the pool only once the schema is ready, so no request can
      // query tables that are still being created.
      await this.ensureSchema(pool);
      this.pool = pool;
      return pool;
    } catch (error) {
      console.error("Azure SQL: Failed to create connection pool:", error);
      await pool.close().catch(() => {});
      this.pool = null;
      this.tokenExpiresAt = null;
      throw error;
    }
  }

  public async query<T = unknown>(
    sql: string,
    params: Record<string, unknown> = {},
  ): Promise<{ recordset: T[] }> {
    const pool = await this.getPool();
    const request = pool.request();

    for (const [name, value] of Object.entries(params)) {
      request.input(name, value);
    }

    const result = await request.query(sql);
    return { recordset: result.recordset as T[] };
  }

  public async applyScheduleAssignmentChanges(
    scope: ScheduleAssignmentScope,
    changes: ScheduleAssignmentChange[],
    replaceAll = false,
    expectedAssignments?: ScheduleAssignmentRecord[],
  ): Promise<void> {
    const mssql = await import("mssql");
    const pool = await this.getPool();
    const transaction = new mssql.Transaction(pool);

    await transaction.begin();
    try {
      if (expectedAssignments) {
        const current = await new mssql.Request(transaction)
          .input("eventCode", mssql.NVarChar, scope.eventCode)
          .input("year", mssql.Int, scope.year)
          .input("competitionType", mssql.NVarChar, scope.competitionType)
          .query<ScheduleAssignmentRecord>(`
            SELECT matchNumber, alliance, position, userId
            FROM matchAssignments WITH (UPDLOCK, HOLDLOCK)
            WHERE eventCode = @eventCode AND year = @year
              AND competitionType = @competitionType
            ORDER BY matchNumber, alliance, position
          `);
        const normalize = (rows: ScheduleAssignmentRecord[]) =>
          JSON.stringify(
            [...rows]
              .sort(
                (a, b) =>
                  a.matchNumber - b.matchNumber ||
                  a.alliance.localeCompare(b.alliance) ||
                  a.position - b.position,
              )
              .map(({ matchNumber, alliance, position, userId }) => ({
                matchNumber,
                alliance,
                position,
                userId,
              })),
          );
        if (normalize(current.recordset) !== normalize(expectedAssignments)) {
          const conflict = new Error("Schedule changed since it was loaded");
          conflict.name = "ScheduleConflictError";
          throw conflict;
        }
      }

      if (replaceAll) {
        await new mssql.Request(transaction)
          .input("eventCode", mssql.NVarChar, scope.eventCode)
          .input("year", mssql.Int, scope.year)
          .input("competitionType", mssql.NVarChar, scope.competitionType)
          .query(`
            DELETE FROM matchAssignments
            WHERE eventCode = @eventCode AND year = @year
              AND competitionType = @competitionType
          `);
      }

      for (const change of changes) {
        const createRequest = () =>
          new mssql.Request(transaction)
            .input("eventCode", mssql.NVarChar, scope.eventCode)
            .input("year", mssql.Int, scope.year)
            .input("competitionType", mssql.NVarChar, scope.competitionType)
            .input("startMatch", mssql.Int, change.startMatch)
            .input("endMatch", mssql.Int, change.endMatch)
            .input("alliance", mssql.NVarChar, change.alliance)
            .input("position", mssql.Int, change.position)
            .input("userId", mssql.NVarChar, change.userId);

        if (!replaceAll) {
          await createRequest().query(`
            DELETE FROM matchAssignments
            WHERE eventCode = @eventCode AND year = @year
              AND competitionType = @competitionType
              AND matchNumber BETWEEN @startMatch AND @endMatch
              AND alliance = @alliance AND position = @position
          `);
        }

        if (change.userId) {
          const values = Array.from(
            { length: change.endMatch - change.startMatch + 1 },
            (_, index) =>
              `(@eventCode, @year, @competitionType, ${change.startMatch + index}, @alliance, @position, @userId)`,
          );
          await createRequest().query(`
            INSERT INTO matchAssignments
              (eventCode, year, competitionType, matchNumber, alliance, position, userId)
            VALUES ${values.join(", ")}
          `);
        }
      }

      await transaction.commit();
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  }

  private isTokenExpired(): boolean {
    if (!this.tokenExpiresAt) return false;
    return new Date() >= this.tokenExpiresAt;
  }

  private async closePool(): Promise<void> {
    if (this.pool) {
      try {
        await this.pool.close();
        console.log("Azure SQL: Connection pool closed");
      } catch (error) {
        console.error("Azure SQL: Error closing connection pool:", error);
      }
      this.pool = null;
      this.tokenExpiresAt = null;
    }
  }

  async addGuestLink(link: GuestLinkRecord): Promise<void> {
    await sqlGuestLinks(this.query.bind(this)).addGuestLink(link);
  }
  async getGuestLinks(): Promise<GuestLinkRecord[]> {
    return sqlGuestLinks(this.query.bind(this)).getGuestLinks();
  }
  async getGuestLink(id: string): Promise<GuestLinkRecord | undefined> {
    return sqlGuestLinks(this.query.bind(this)).getGuestLink(id);
  }
  async updateGuestLinkAccess(id: string, access: { canAddScouting: boolean; canViewNotes: boolean }): Promise<void> {
    await sqlGuestLinks(this.query.bind(this)).updateGuestLinkAccess(id, access);
  }
  async revokeGuestLink(id: string, revokedAt: number): Promise<void> {
    await sqlGuestLinks(this.query.bind(this)).revokeGuestLink(id, revokedAt);
  }
  /** One version read per cold start instead of re-running every DDL statement. */
  private async ensureSchema(pool: import("mssql").ConnectionPool): Promise<void> {
    try {
      const result = await pool
        .request()
        .query<{ version: number | null }>(`SELECT MAX(version) AS version FROM athenaSchema`);
      if ((result.recordset[0]?.version ?? 0) >= SCHEMA_VERSION) return;
    } catch {
      // The marker table predates this check or the database is new.
    }
    await this.initializeTables(pool);
    for (const table of ["pitEntries", "matchEntries"]) {
      await pool.request().query(`IF COL_LENGTH('${table}', 'transferHistory') IS NULL ALTER TABLE ${table} ADD transferHistory NVARCHAR(MAX) NULL`);
    }
    await pool.request().input("version", SCHEMA_VERSION).query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE name='athenaSchema' AND xtype='U')
      CREATE TABLE athenaSchema (version INT NOT NULL);
      DELETE FROM athenaSchema;
      INSERT INTO athenaSchema (version) VALUES (@version);
    `);
  }

  private async initializeTables(
    pool: import("mssql").ConnectionPool,
  ): Promise<void> {

    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE name='guestLinks' AND xtype='U')
      CREATE TABLE guestLinks (
        id NVARCHAR(32) PRIMARY KEY,
        data NVARCHAR(MAX) NOT NULL,
        revokedAt BIGINT NULL
      )
    `);
    // Create users table
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE name='users' AND xtype='U')
      CREATE TABLE users (
        id NVARCHAR(255) PRIMARY KEY,
        name NVARCHAR(255),
        username NVARCHAR(255) UNIQUE NOT NULL,
        password_hash NVARCHAR(255) NOT NULL,
        role NVARCHAR(50) DEFAULT 'scout',
        created_at DATETIME DEFAULT GETDATE(),
        updated_at DATETIME DEFAULT GETDATE()
      )
    `);

    // Create pitEntries table
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE name='pitEntries' AND xtype='U')
      CREATE TABLE pitEntries (
        id INT IDENTITY(1,1) PRIMARY KEY,
        teamNumber INT NOT NULL,
        year INT NOT NULL,
        competitionType NVARCHAR(10) DEFAULT 'FRC' NOT NULL,
        driveTrain NVARCHAR(50) NOT NULL,
        weight DECIMAL(10,2) NULL,
        length DECIMAL(10,2) NULL,
        width DECIMAL(10,2) NULL,
        eventName NVARCHAR(255),
        eventCode NVARCHAR(50),
        userId NVARCHAR(255),
        gameSpecificData NVARCHAR(MAX),
        autoDrawing NVARCHAR(MAX),
        notes NVARCHAR(MAX),
        created_at DATETIME DEFAULT GETDATE(),
        updated_at DATETIME DEFAULT GETDATE(),
        FOREIGN KEY (userId) REFERENCES users(id) ON DELETE SET NULL,
        CONSTRAINT uq_pit_entry UNIQUE (teamNumber, eventCode, year, competitionType)
      )
    `);

    // Measurements are optional in scouting forms, including on existing databases.
    await pool.request().query(`
      ALTER TABLE pitEntries ALTER COLUMN weight DECIMAL(10,2) NULL;
      ALTER TABLE pitEntries ALTER COLUMN length DECIMAL(10,2) NULL;
      ALTER TABLE pitEntries ALTER COLUMN width DECIMAL(10,2) NULL;
    `);

    // Add autoDrawing column to pitEntries table if it doesn't exist
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM INFORMATION_SCHEMA.COLUMNS 
                     WHERE TABLE_NAME = 'pitEntries' AND COLUMN_NAME = 'autoDrawing')
      ALTER TABLE pitEntries ADD autoDrawing NVARCHAR(MAX)
    `);

    // Create matchEntries table
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE name='matchEntries' AND xtype='U')
      CREATE TABLE matchEntries (
        id INT IDENTITY(1,1) PRIMARY KEY,
        matchNumber INT NOT NULL,
        teamNumber INT NOT NULL,
        year INT NOT NULL,
        competitionType NVARCHAR(10) DEFAULT 'FRC' NOT NULL,
        alliance NVARCHAR(10) NOT NULL,
        alliancePosition INT,
        eventName NVARCHAR(255),
        eventCode NVARCHAR(50),
        userId NVARCHAR(255),
        gameSpecificData NVARCHAR(MAX),
        notes NVARCHAR(MAX),
        timestamp DATETIME2 NOT NULL,
        created_at DATETIME DEFAULT GETDATE(),
        updated_at DATETIME DEFAULT GETDATE(),
        FOREIGN KEY (userId) REFERENCES users(id) ON DELETE SET NULL,
        CONSTRAINT uq_match_entry UNIQUE (teamNumber, matchNumber, eventCode, year, competitionType)
      )
    `);

    // Create customEvents table
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE name='customEvents' AND xtype='U')
      CREATE TABLE customEvents (
        id INT IDENTITY(1,1) PRIMARY KEY,
        eventCode NVARCHAR(50) UNIQUE NOT NULL,
        name NVARCHAR(255) NOT NULL,
        date DATE NOT NULL,
        endDate DATE,
        matchCount INT NOT NULL DEFAULT 0,
        location NVARCHAR(255),
        region NVARCHAR(100),
        year INT NOT NULL,
        competitionType NVARCHAR(10) DEFAULT 'FRC' NOT NULL,
        created_at DATETIME DEFAULT GETDATE(),
        updated_at DATETIME DEFAULT GETDATE()
      )
    `);

    // Create matchAssignments table (source of truth for per-match scouting schedule)
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE name='matchAssignments' AND xtype='U')
      CREATE TABLE matchAssignments (
        id INT IDENTITY(1,1) PRIMARY KEY,
        eventCode NVARCHAR(50) NOT NULL,
        year INT NOT NULL,
        competitionType NVARCHAR(10) DEFAULT 'FRC' NOT NULL,
        matchNumber INT NOT NULL,
        alliance NVARCHAR(10) NOT NULL,
        position INT NOT NULL,
        userId NVARCHAR(255) NOT NULL,
        created_at DATETIME DEFAULT GETDATE(),
        FOREIGN KEY (userId) REFERENCES users(id) ON DELETE CASCADE,
        CONSTRAINT uq_match_assignment UNIQUE (eventCode, year, competitionType, matchNumber, alliance, position)
      )
    `);

    // Must be its own batch: SQL Server compiles a whole batch up front, so the
    // INSERT below would fail with "Invalid column name" if the column were
    // added in the same batch.
    await pool.request().query(`
      IF COL_LENGTH('matchAssignments', 'competitionType') IS NULL
        ALTER TABLE matchAssignments ADD competitionType NVARCHAR(10) NOT NULL
          CONSTRAINT DF_matchAssignments_competitionType DEFAULT 'FRC';
    `);

    await pool.request().query(`
      IF EXISTS (
        SELECT 1 FROM sys.indexes i
        WHERE i.object_id = OBJECT_ID('matchAssignments')
          AND i.name = 'uq_match_assignment'
          AND NOT EXISTS (
            SELECT 1 FROM sys.index_columns ic
            JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
            WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id
              AND c.name = 'competitionType'
          )
      )
      BEGIN
        ALTER TABLE matchAssignments DROP CONSTRAINT uq_match_assignment;
        -- Legacy rows had no competition discriminator. Copy them into both
        -- namespaces so an existing FTC schedule is not lost during migration.
        INSERT INTO matchAssignments
          (eventCode, year, competitionType, matchNumber, alliance, position, userId, created_at)
        SELECT eventCode, year, 'FTC', matchNumber, alliance, position, userId, created_at
        FROM matchAssignments
        WHERE competitionType = 'FRC';
        ALTER TABLE matchAssignments ADD CONSTRAINT uq_match_assignment
          UNIQUE (eventCode, year, competitionType, matchNumber, alliance, position);
      END
    `);

    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'users' AND COLUMN_NAME = 'deactivatedAt')
      ALTER TABLE users ADD deactivatedAt DATETIME NULL;
      IF NOT EXISTS (SELECT * FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'users' AND COLUMN_NAME = 'sessionVersion')
      ALTER TABLE users ADD sessionVersion INT NOT NULL DEFAULT 0;
    `);

    // Add preferredPartners column to users table if it doesn't exist
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM INFORMATION_SCHEMA.COLUMNS 
                     WHERE TABLE_NAME = 'users' AND COLUMN_NAME = 'preferredPartners')
      ALTER TABLE users ADD preferredPartners NVARCHAR(MAX)
    `);

    // Add avatarUrl column to users table if it doesn't exist
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM INFORMATION_SCHEMA.COLUMNS 
                     WHERE TABLE_NAME = 'users' AND COLUMN_NAME = 'avatarUrl')
      ALTER TABLE users ADD avatarUrl NVARCHAR(1024)
    `);

    // Add avatarData column to users table if it doesn't exist
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM INFORMATION_SCHEMA.COLUMNS 
                     WHERE TABLE_NAME = 'users' AND COLUMN_NAME = 'avatarData')
      ALTER TABLE users ADD avatarData VARBINARY(MAX)
    `);

    // Add avatarMimeType column to users table if it doesn't exist
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM INFORMATION_SCHEMA.COLUMNS 
                     WHERE TABLE_NAME = 'users' AND COLUMN_NAME = 'avatarMimeType')
      ALTER TABLE users ADD avatarMimeType NVARCHAR(100)
    `);

    // Push subscriptions are stored per account as a JSON array.
    await pool.request().query(`
      IF COL_LENGTH('users', 'push_subscriptions') IS NULL
      ALTER TABLE users ADD push_subscriptions NVARCHAR(MAX)
    `);

    // Create picklists table
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE name='picklists' AND xtype='U')
      CREATE TABLE picklists (
        id INT IDENTITY(1,1) PRIMARY KEY,
        eventCode NVARCHAR(50) NOT NULL,
        year INT NOT NULL,
        competitionType NVARCHAR(10) DEFAULT 'FRC' NOT NULL,
        picklistType NVARCHAR(20) DEFAULT 'main' NOT NULL,
        created_at DATETIME DEFAULT GETDATE(),
        updated_at DATETIME DEFAULT GETDATE(),
        CONSTRAINT uq_picklist UNIQUE (eventCode, year, competitionType, picklistType)
      )
    `);

    // Add optional columns to picklists if they don't exist
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM INFORMATION_SCHEMA.COLUMNS 
                     WHERE TABLE_NAME = 'picklists' AND COLUMN_NAME = 'name')
      ALTER TABLE picklists ADD name NVARCHAR(255)
    `);

    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM INFORMATION_SCHEMA.COLUMNS 
                     WHERE TABLE_NAME = 'picklists' AND COLUMN_NAME = 'createdBy')
      ALTER TABLE picklists ADD createdBy NVARCHAR(255)
    `);

    // Create picklistEntries table
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE name='picklistEntries' AND xtype='U')
      CREATE TABLE picklistEntries (
        id INT IDENTITY(1,1) PRIMARY KEY,
        picklistId INT NOT NULL,
        teamNumber INT NOT NULL,
        rank INT NOT NULL,
        source NVARCHAR(50),
        notes NVARCHAR(MAX),
        created_at DATETIME DEFAULT GETDATE(),
        updated_at DATETIME DEFAULT GETDATE(),
        FOREIGN KEY (picklistId) REFERENCES picklists(id) ON DELETE CASCADE,
        CONSTRAINT uq_picklist_team UNIQUE (picklistId, teamNumber)
      )
    `);

    // Remove legacy persisted qualification ranking; live rankings are sourced from event APIs.
    await pool.request().query(`
      IF EXISTS (SELECT * FROM INFORMATION_SCHEMA.COLUMNS
                 WHERE TABLE_NAME = 'picklistEntries' AND COLUMN_NAME = 'qualRanking')
      ALTER TABLE picklistEntries DROP COLUMN qualRanking
    `);

    // Create picklistNotes table
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE name='picklistNotes' AND xtype='U')
      CREATE TABLE picklistNotes (
        id INT IDENTITY(1,1) PRIMARY KEY,
        picklistId INT NOT NULL,
        teamNumber INT NOT NULL,
        note NVARCHAR(MAX),
        created_at DATETIME DEFAULT GETDATE(),
        updated_at DATETIME DEFAULT GETDATE(),
        FOREIGN KEY (picklistId) REFERENCES picklists(id) ON DELETE CASCADE
      )
    `);
  }

  // Pit scouting methods
  async addPitEntry(
    entry: Omit<PitEntry, "id">,
    transaction?: import("mssql").Transaction,
  ): Promise<number> {
    const pool = await this.getPool();
    const mssql = await import("mssql");

    try {
      const result = await (transaction ?? pool)
        .request()
        .input("teamNumber", mssql.Int, entry.teamNumber)
        .input("year", mssql.Int, entry.year)
        .input("competitionType", mssql.NVarChar, entry.competitionType)
        .input("driveTrain", mssql.NVarChar, entry.driveTrain)
        .input(
          "weight",
          mssql.Decimal(10, 2),
          entry.weight !== undefined ? entry.weight : null,
        )
        .input(
          "length",
          mssql.Decimal(10, 2),
          entry.length !== undefined ? entry.length : null,
        )
        .input(
          "width",
          mssql.Decimal(10, 2),
          entry.width !== undefined ? entry.width : null,
        )
        .input("eventName", mssql.NVarChar, entry.eventName)
        .input("eventCode", mssql.NVarChar, entry.eventCode)
        .input("userId", mssql.NVarChar, entry.userId || null)
        .input(
          "gameSpecificData",
          mssql.NVarChar,
          JSON.stringify(entry.gameSpecificData),
        )
        .input("autoDrawing", mssql.NVarChar, entry.autoDrawing || null)
        .input("notes", mssql.NVarChar, entry.notes || null).query(`
          INSERT INTO pitEntries (teamNumber, year, competitionType, driveTrain, weight, length, width, eventName, eventCode, userId, gameSpecificData, autoDrawing, notes)
          OUTPUT INSERTED.id
          VALUES (@teamNumber, @year, @competitionType, @driveTrain, @weight, @length, @width, @eventName, @eventCode, @userId, @gameSpecificData, @autoDrawing, @notes)
        `);

      return result.recordset[0].id;
    } catch (error) {
      // Check for unique constraint violation (SQL Server error code 2627)
      if (
        getDriverErrorNumber(error) === 2627 ||
        getErrorMessage(error).includes("uq_pit_entry")
      ) {
        throw new ScoutingError(
          409,
          `Duplicate pit entry: Team ${entry.teamNumber} already has a pit scouting entry for this event`,
        );
      }
      throw error;
    }
  }

  async getPitEntry(
    teamNumber: number,
    year: number,
    competitionType?: CompetitionType,
    eventCode?: string,
  ): Promise<PitEntry | undefined> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    let query =
      "SELECT * FROM pitEntries WHERE teamNumber = @teamNumber AND year = @year";
    let request = pool
      .request()
      .input("teamNumber", mssql.Int, teamNumber)
      .input("year", mssql.Int, year);

    if (competitionType) {
      query += " AND competitionType = @competitionType";
      request = request.input(
        "competitionType",
        mssql.NVarChar,
        competitionType,
      );
    }

    if (eventCode) {
      query += " AND eventCode = @eventCode";
      request = request.input("eventCode", mssql.NVarChar, eventCode);
    }

    const result = await request.query<PitEntryRow>(query);

    if (result.recordset.length === 0) {
      return undefined;
    }

    return toPitEntry(result.recordset[0]);
  }

  async getPitEntryById(id: number): Promise<PitEntry | undefined> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    const result = await pool
      .request()
      .input("id", mssql.Int, id)
      .query<PitEntryRow>("SELECT * FROM pitEntries WHERE id = @id");
    return result.recordset[0] ? toPitEntry(result.recordset[0]) : undefined;
  }

  async getMatchEntryById(id: number): Promise<MatchEntry | undefined> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    const result = await pool
      .request()
      .input("id", mssql.Int, id)
      .query<MatchEntryRow>("SELECT * FROM matchEntries WHERE id = @id");
    return result.recordset[0] ? toMatchEntry(result.recordset[0]) : undefined;
  }

  async getAllPitEntries(
    year?: number,
    eventCode?: string,
    competitionType?: CompetitionType,
  ): Promise<PitEntry[]> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    let query = "SELECT * FROM pitEntries";
    let request = pool.request();
    const conditions: string[] = [];

    if (year !== undefined) {
      conditions.push("year = @year");
      request = request.input("year", mssql.Int, year);
    }

    if (eventCode !== undefined) {
      conditions.push("eventCode = @eventCode");
      request = request.input("eventCode", mssql.NVarChar, eventCode);
    }

    if (competitionType !== undefined) {
      conditions.push("competitionType = @competitionType");
      request = request.input(
        "competitionType",
        mssql.NVarChar,
        competitionType,
      );
    }

    if (conditions.length > 0) {
      query += " WHERE " + conditions.join(" AND ");
    }

    const result = await request.query<PitEntryRow>(query);

    return result.recordset.map(toPitEntry);
  }

  async transferScoutingEntry(kind: "match" | "pit", id: number, transfer: EntryTransfer): Promise<void> {
    const table = kind === "match" ? "matchEntries" : "pitEntries";
    const pool = await this.getPool();
    const mssql = await import("mssql");
    const corrections = transferCorrections(transfer);
    try {
      const request = pool.request()
        .input("id", mssql.Int, id)
        .input("eventCode", mssql.NVarChar, transfer.to.eventCode)
        .input("eventName", mssql.NVarChar, transfer.to.eventName)
        .input("transfer", mssql.NVarChar(mssql.MAX), JSON.stringify(transfer))
        .input("oldEvent", mssql.NVarChar, transfer.from.eventCode ?? "")
        .input("year", mssql.Int, transfer.from.year)
        .input("competitionType", mssql.NVarChar, transfer.from.competitionType);
      for (const change of corrections) {
        const type = change.field === "alliance" ? mssql.NVarChar : mssql.Int;
        request.input(`to_${change.field}`, type, change.to).input(`from_${change.field}`, type, change.from);
      }
      // Corrected fields must still hold their old values, or a concurrent edit would be overwritten.
      const result = await request.query(`UPDATE ${table} SET eventCode = @eventCode, eventName = @eventName,
          ${corrections.map(({ field }) => `${field} = @to_${field}, `).join("")}
          transferHistory = JSON_MODIFY(COALESCE(transferHistory, '[]'), 'append $', JSON_QUERY(@transfer))
          WHERE id = @id AND COALESCE(eventCode, '') = @oldEvent AND year = @year AND competitionType = @competitionType
          ${corrections.map(({ field }) => `AND (${field} = @from_${field} OR (${field} IS NULL AND @from_${field} IS NULL))`).join(" ")}`);
      if (result.rowsAffected[0] !== 1) throw new ScoutingError(409, "Entry changed before transfer; reload and try again");
    } catch (error) {
      if ([2601, 2627].includes(getDriverErrorNumber(error) ?? 0)) throw new ScoutingError(409, "A scouting entry already exists at the destination");
      throw error;
    }
  }

  async updatePitEntry(id: number, updates: Partial<PitEntry>): Promise<void> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    const setParts: string[] = [];
    const request = pool.request().input("id", mssql.Int, id);

    if (updates.teamNumber !== undefined) {
      setParts.push("teamNumber = @teamNumber");
      request.input("teamNumber", mssql.Int, updates.teamNumber);
    }
    if (updates.year !== undefined) {
      setParts.push("year = @year");
      request.input("year", mssql.Int, updates.year);
    }
    if (updates.driveTrain !== undefined) {
      setParts.push("driveTrain = @driveTrain");
      request.input("driveTrain", mssql.NVarChar, updates.driveTrain);
    }
    if (updates.weight !== undefined) {
      setParts.push("weight = @weight");
      request.input("weight", mssql.Decimal(10, 2), updates.weight);
    }
    if (updates.length !== undefined) {
      setParts.push("length = @length");
      request.input("length", mssql.Decimal(10, 2), updates.length);
    }
    if (updates.width !== undefined) {
      setParts.push("width = @width");
      request.input("width", mssql.Decimal(10, 2), updates.width);
    }
    if (updates.eventName !== undefined) {
      setParts.push("eventName = @eventName");
      request.input("eventName", mssql.NVarChar, updates.eventName);
    }
    if (updates.eventCode !== undefined) {
      setParts.push("eventCode = @eventCode");
      request.input("eventCode", mssql.NVarChar, updates.eventCode);
    }
    if (updates.gameSpecificData !== undefined) {
      setParts.push("gameSpecificData = @gameSpecificData");
      request.input(
        "gameSpecificData",
        mssql.NVarChar,
        JSON.stringify(updates.gameSpecificData),
      );
    }
    if (updates.notes !== undefined) {
      setParts.push("notes = @notes");
      request.input("notes", mssql.NVarChar, updates.notes);
    }
    if (updates.autoDrawing !== undefined) {
      setParts.push("autoDrawing = @autoDrawing");
      request.input("autoDrawing", mssql.NVarChar, updates.autoDrawing);
    }

    if (setParts.length > 0) {
      const query = `UPDATE pitEntries SET ${setParts.join(", ")} WHERE id = @id`;
      await request.query(query).catch(rethrowDuplicateEdit);
    }
  }

  async deletePitEntry(id: number): Promise<void> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    await pool
      .request()
      .input("id", mssql.Int, id)
      .query("DELETE FROM pitEntries WHERE id = @id");
  }

  async checkPitScoutExists(
    teamNumber: number,
    eventCode: string,
    year: number,
    competitionType: CompetitionType,
  ): Promise<boolean> {
    try {
      const pool = await this.getPool();
      const mssql = await import("mssql");
      const result = await pool
        .request()
        .input("teamNumber", mssql.Int, teamNumber)
        .input("eventCode", mssql.NVarChar, eventCode)
        .input("year", mssql.Int, year)
        .input("competitionType", mssql.NVarChar, competitionType).query(`
          SELECT COUNT(*) as count
          FROM pitEntries
          WHERE teamNumber = @teamNumber AND eventCode = @eventCode
            AND year = @year AND competitionType = @competitionType
        `);

      return result.recordset[0].count > 0;
    } catch (error) {
      console.error("Error checking pit scout existence:", error);
      throw error;
    }
  }

  // Match scouting methods
  async addMatchEntry(
    entry: Omit<MatchEntry, "id">,
    transaction?: import("mssql").Transaction,
  ): Promise<number> {
    const pool = await this.getPool();
    const mssql = await import("mssql");

    try {
      const result = await (transaction ?? pool)
        .request()
        .input("matchNumber", mssql.Int, entry.matchNumber)
        .input("teamNumber", mssql.Int, entry.teamNumber)
        .input("year", mssql.Int, entry.year)
        .input("competitionType", mssql.NVarChar, entry.competitionType)
        .input("alliance", mssql.NVarChar, entry.alliance)
        .input("alliancePosition", mssql.Int, entry.alliancePosition || null)
        .input("eventName", mssql.NVarChar, entry.eventName)
        .input("eventCode", mssql.NVarChar, entry.eventCode)
        .input("userId", mssql.NVarChar, entry.userId || null)
        .input(
          "gameSpecificData",
          mssql.NVarChar,
          JSON.stringify(entry.gameSpecificData),
        )
        .input("notes", mssql.NVarChar, entry.notes)
        .input("timestamp", mssql.DateTime2, entry.timestamp).query(`
          INSERT INTO matchEntries (matchNumber, teamNumber, year, competitionType, alliance, alliancePosition, eventName, eventCode, userId, gameSpecificData, notes, timestamp)
          OUTPUT INSERTED.id
          VALUES (@matchNumber, @teamNumber, @year, @competitionType, @alliance, @alliancePosition, @eventName, @eventCode, @userId, @gameSpecificData, @notes, @timestamp)
        `);

      return result.recordset[0].id;
    } catch (error) {
      // Check for unique constraint violation (SQL Server error code 2627)
      if (
        getDriverErrorNumber(error) === 2627 ||
        getErrorMessage(error).includes("uq_match_entry")
      ) {
        throw new ScoutingError(
          409,
          `Duplicate match entry: Team ${entry.teamNumber} already has an entry for match ${entry.matchNumber} at this event`,
        );
      }
      throw error;
    }
  }

  async getMatchEntries(
    teamNumber: number,
    year?: number,
    competitionType?: CompetitionType,
  ): Promise<MatchEntry[]> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    let query = "SELECT * FROM matchEntries WHERE teamNumber = @teamNumber";
    let request = pool.request().input("teamNumber", mssql.Int, teamNumber);

    if (year !== undefined) {
      query += " AND year = @year";
      request = request.input("year", mssql.Int, year);
    }

    if (competitionType !== undefined) {
      query += " AND competitionType = @competitionType";
      request = request.input(
        "competitionType",
        mssql.NVarChar,
        competitionType,
      );
    }

    const result = await request.query<MatchEntryRow>(query);

    return result.recordset.map(toMatchEntry);
  }

  async getAllMatchEntries(
    year?: number,
    eventCode?: string,
    competitionType?: CompetitionType,
  ): Promise<MatchEntry[]> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    let query = "SELECT * FROM matchEntries";
    let request = pool.request();
    const conditions: string[] = [];

    if (year !== undefined) {
      conditions.push("year = @year");
      request = request.input("year", mssql.Int, year);
    }

    if (eventCode !== undefined) {
      conditions.push("eventCode = @eventCode");
      request = request.input("eventCode", mssql.NVarChar, eventCode);
    }

    if (competitionType !== undefined) {
      conditions.push("competitionType = @competitionType");
      request = request.input(
        "competitionType",
        mssql.NVarChar,
        competitionType,
      );
    }

    if (conditions.length > 0) {
      query += " WHERE " + conditions.join(" AND ");
    }

    const result = await request.query<MatchEntryRow>(query);

    return result.recordset.map(toMatchEntry);
  }

  async updateMatchEntry(
    id: number,
    updates: Partial<MatchEntry>,
  ): Promise<void> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    const setParts: string[] = [];
    const request = pool.request().input("id", mssql.Int, id);

    if (updates.matchNumber !== undefined) {
      setParts.push("matchNumber = @matchNumber");
      request.input("matchNumber", mssql.Int, updates.matchNumber);
    }
    if (updates.teamNumber !== undefined) {
      setParts.push("teamNumber = @teamNumber");
      request.input("teamNumber", mssql.Int, updates.teamNumber);
    }
    if (updates.year !== undefined) {
      setParts.push("year = @year");
      request.input("year", mssql.Int, updates.year);
    }
    if (updates.alliance !== undefined) {
      setParts.push("alliance = @alliance");
      request.input("alliance", mssql.NVarChar, updates.alliance);
    }
    if (updates.alliancePosition !== undefined) {
      setParts.push("alliancePosition = @alliancePosition");
      request.input("alliancePosition", mssql.Int, updates.alliancePosition);
    }
    if (updates.eventName !== undefined) {
      setParts.push("eventName = @eventName");
      request.input("eventName", mssql.NVarChar, updates.eventName);
    }
    if (updates.eventCode !== undefined) {
      setParts.push("eventCode = @eventCode");
      request.input("eventCode", mssql.NVarChar, updates.eventCode);
    }
    if (updates.gameSpecificData !== undefined) {
      setParts.push("gameSpecificData = @gameSpecificData");
      request.input(
        "gameSpecificData",
        mssql.NVarChar,
        JSON.stringify(updates.gameSpecificData),
      );
    }
    if (updates.notes !== undefined) {
      setParts.push("notes = @notes");
      request.input("notes", mssql.NVarChar, updates.notes);
    }
    if (updates.timestamp !== undefined) {
      setParts.push("timestamp = @timestamp");
      request.input("timestamp", mssql.DateTime2, updates.timestamp);
    }

    if (setParts.length > 0) {
      const query = `UPDATE matchEntries SET ${setParts.join(", ")} WHERE id = @id`;
      await request.query(query).catch(rethrowDuplicateEdit);
    }
  }

  async deleteMatchEntry(id: number): Promise<void> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    await pool
      .request()
      .input("id", mssql.Int, id)
      .query("DELETE FROM matchEntries WHERE id = @id");
  }

  async checkMatchScoutExists(
    teamNumber: number,
    matchNumber: number,
    eventCode: string,
    year: number,
    competitionType: CompetitionType,
  ): Promise<boolean> {
    try {
      const pool = await this.getPool();
      const mssql = await import("mssql");
      const result = await pool
        .request()
        .input("teamNumber", mssql.Int, teamNumber)
        .input("matchNumber", mssql.Int, matchNumber)
        .input("eventCode", mssql.NVarChar, eventCode)
        .input("year", mssql.Int, year)
        .input("competitionType", mssql.NVarChar, competitionType).query(`
          SELECT COUNT(*) as count
          FROM matchEntries
          WHERE teamNumber = @teamNumber
            AND matchNumber = @matchNumber
            AND eventCode = @eventCode
            AND year = @year
            AND competitionType = @competitionType
        `);

      return result.recordset[0].count > 0;
    } catch (error) {
      console.error("Error checking match scout existence:", error);
      throw error;
    }
  }

  // Custom events
  async addCustomEvent(event: Omit<CustomEvent, "id">): Promise<number> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    const result = await pool
      .request()
      .input("eventCode", mssql.NVarChar, event.eventCode)
      .input("name", mssql.NVarChar, event.name)
      .input("date", mssql.Date, event.date)
      .input("endDate", mssql.Date, event.endDate || null)
      .input("matchCount", mssql.Int, event.matchCount)
      .input("location", mssql.NVarChar, event.location || null)
      .input("region", mssql.NVarChar, event.region || null)
      .input("year", mssql.Int, event.year)
      .input("competitionType", mssql.NVarChar, event.competitionType).query(`
        INSERT INTO customEvents (eventCode, name, date, endDate, matchCount, location, region, year, competitionType)
        OUTPUT INSERTED.id
        VALUES (@eventCode, @name, @date, @endDate, @matchCount, @location, @region, @year, @competitionType)
      `);

    return result.recordset[0].id;
  }

  async getCustomEvent(
    eventCode: string,
    competitionType?: CompetitionType,
  ): Promise<CustomEvent | undefined> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    let query = "SELECT * FROM customEvents WHERE eventCode = @eventCode";
    let request = pool.request().input("eventCode", mssql.NVarChar, eventCode);

    if (competitionType) {
      query += " AND competitionType = @competitionType";
      request = request.input(
        "competitionType",
        mssql.NVarChar,
        competitionType,
      );
    }

    const result = await request.query<CustomEventRow>(query);

    if (result.recordset.length === 0) {
      return undefined;
    }

    return toCustomEvent(result.recordset[0]);
  }

  async getAllCustomEvents(
    year?: number,
    competitionType?: CompetitionType,
  ): Promise<CustomEvent[]> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    let query = "SELECT * FROM customEvents";
    const request = pool.request();
    const conditions: string[] = [];

    if (year !== undefined) {
      conditions.push("year = @year");
      request.input("year", mssql.Int, year);
    }

    if (competitionType !== undefined) {
      conditions.push("competitionType = @competitionType");
      request.input("competitionType", mssql.NVarChar, competitionType);
    }

    if (conditions.length > 0) {
      query += " WHERE " + conditions.join(" AND ");
    }

    query += " ORDER BY date DESC";

    const result = await request.query<CustomEventRow>(query);

    return result.recordset.map(toCustomEvent);
  }

  async updateCustomEvent(
    eventCode: string,
    updates: Partial<CustomEvent>,
  ): Promise<void> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    const request = pool
      .request()
      .input("eventCode", mssql.NVarChar, eventCode);

    const setParts: string[] = [];
    const validFields = [
      "name",
      "date",
      "endDate",
      "matchCount",
      "location",
      "region",
      "year",
    ];

    for (const [key, value] of Object.entries(updates)) {
      if (validFields.includes(key)) {
        const paramName = `@${key}`;
        setParts.push(`${key} = ${paramName}`);
        request.input(
          key,
          key === "date" || key === "endDate"
            ? mssql.Date
            : key === "matchCount" || key === "year"
              ? mssql.Int
              : mssql.NVarChar,
          value,
        );
      }
    }

    if (setParts.length === 0) {
      return; // Nothing to update
    }

    const query = `UPDATE customEvents SET ${setParts.join(", ")} WHERE eventCode = @eventCode`;
    await request.query(query);
  }

  async deleteCustomEvent(eventCode: string): Promise<void> {
    const pool = await this.getPool();
    const mssql = await import("mssql");

    // Delete the event and ALL event-scoped data. These tables are not all related
    // by foreign keys, so we must explicitly delete by (eventCode, year, competitionType)
    // where applicable.
    const tx = new mssql.Transaction(pool);
    await tx.begin();

    try {
      const req = new mssql.Request(tx);
      req.input("eventCode", mssql.NVarChar, eventCode);

      // Fetch event metadata first (year + competitionType) so we can delete related rows reliably.
      const metaResult = await req.query(
        "SELECT TOP 1 year, competitionType FROM customEvents WHERE eventCode = @eventCode",
      );

      // If the event doesn't exist, treat as a no-op to keep DELETE idempotent.
      if (metaResult.recordset.length === 0) {
        await tx.rollback();
        return;
      }

      const year = metaResult.recordset[0].year as number;
      const competitionType = (metaResult.recordset[0].competitionType ||
        "FRC") as CompetitionType;

      // Match assignments
      await new mssql.Request(tx)
        .input("eventCode", mssql.NVarChar, eventCode)
        .input("year", mssql.Int, year)
        .query(
          "DELETE FROM matchAssignments WHERE eventCode = @eventCode AND year = @year",
        );

      // Picklists -> (entries, notes) are FK cascaded, but delete picklists for this event.
      await new mssql.Request(tx)
        .input("eventCode", mssql.NVarChar, eventCode)
        .input("year", mssql.Int, year)
        .input("competitionType", mssql.NVarChar, competitionType)
        .query(
          "DELETE FROM picklists WHERE eventCode = @eventCode AND year = @year AND competitionType = @competitionType",
        );

      // Scouted data
      await new mssql.Request(tx)
        .input("eventCode", mssql.NVarChar, eventCode)
        .input("year", mssql.Int, year)
        .input("competitionType", mssql.NVarChar, competitionType)
        .query(
          "DELETE FROM matchEntries WHERE eventCode = @eventCode AND year = @year AND competitionType = @competitionType",
        );

      await new mssql.Request(tx)
        .input("eventCode", mssql.NVarChar, eventCode)
        .input("year", mssql.Int, year)
        .input("competitionType", mssql.NVarChar, competitionType)
        .query(
          "DELETE FROM pitEntries WHERE eventCode = @eventCode AND year = @year AND competitionType = @competitionType",
        );

      // Finally delete the event itself
      await new mssql.Request(tx)
        .input("eventCode", mssql.NVarChar, eventCode)
        .query("DELETE FROM customEvents WHERE eventCode = @eventCode");

      await tx.commit();
    } catch (err) {
      await tx.rollback();
      throw err;
    }
  }

  // Picklist methods
  async addPicklist(
    picklist: Omit<Picklist, "id" | "created_at" | "updated_at">,
  ): Promise<number> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    const result = await pool
      .request()
      .input("eventCode", mssql.NVarChar, picklist.eventCode)
      .input("year", mssql.Int, picklist.year)
      .input("competitionType", mssql.NVarChar, picklist.competitionType)
      .input("picklistType", mssql.NVarChar, picklist.picklistType || "main")
      .input("name", mssql.NVarChar, picklist.name ?? null)
      .input("createdBy", mssql.NVarChar, picklist.createdBy ?? null).query(`
        INSERT INTO picklists (eventCode, year, competitionType, picklistType, name, createdBy)
        OUTPUT INSERTED.id
        VALUES (@eventCode, @year, @competitionType, @picklistType, @name, @createdBy)
      `);

    return result.recordset[0].id;
  }

  async getPicklist(id: number): Promise<Picklist | undefined> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    const result = await pool
      .request()
      .input("id", mssql.Int, id)
      .query<PicklistRow>("SELECT * FROM picklists WHERE id = @id");

    if (result.recordset.length === 0) return undefined;
    return toPicklist(result.recordset[0]);
  }

  async getPicklistByEvent(
    eventCode: string,
    year: number,
    competitionType?: CompetitionType,
    picklistType?: string,
  ): Promise<Picklist | undefined> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    let query =
      "SELECT * FROM picklists WHERE eventCode = @eventCode AND year = @year";
    let request = pool
      .request()
      .input("eventCode", mssql.NVarChar, eventCode)
      .input("year", mssql.Int, year);

    if (competitionType) {
      query += " AND competitionType = @competitionType";
      request = request.input(
        "competitionType",
        mssql.NVarChar,
        competitionType,
      );
    }

    if (picklistType) {
      query += " AND picklistType = @picklistType";
      request = request.input("picklistType", mssql.NVarChar, picklistType);
    }

    query += " ORDER BY id ASC";

    const result = await request.query<PicklistRow>(query);
    if (result.recordset.length === 0) return undefined;
    return toPicklist(result.recordset[0]);
  }

  async getPicklistsByEvent(
    eventCode: string,
    year: number,
    competitionType?: CompetitionType,
  ): Promise<Picklist[]> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    let query =
      "SELECT * FROM picklists WHERE eventCode = @eventCode AND year = @year";
    let request = pool
      .request()
      .input("eventCode", mssql.NVarChar, eventCode)
      .input("year", mssql.Int, year);

    if (competitionType) {
      query += " AND competitionType = @competitionType";
      request = request.input(
        "competitionType",
        mssql.NVarChar,
        competitionType,
      );
    }

    query += " ORDER BY picklistType, id";
    const result = await request.query<PicklistRow>(query);
    return result.recordset.map(toPicklist);
  }

  async updatePicklist(id: number, updates: Partial<Picklist>): Promise<void> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    const setParts: string[] = [];
    const request = pool.request().input("id", mssql.Int, id);

    if (updates.name !== undefined) {
      setParts.push("name = @name");
      request.input("name", mssql.NVarChar, updates.name);
    }
    if (updates.picklistType !== undefined) {
      setParts.push("picklistType = @picklistType");
      request.input("picklistType", mssql.NVarChar, updates.picklistType);
    }

    if (setParts.length === 0) return;

    setParts.push("updated_at = GETDATE()");
    const query = `UPDATE picklists SET ${setParts.join(", ")} WHERE id = @id`;
    await request.query(query);
  }

  async deletePicklist(id: number): Promise<void> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    await pool
      .request()
      .input("id", mssql.Int, id)
      .query("DELETE FROM picklists WHERE id = @id");
  }

  // Picklist entries
  async addPicklistEntry(
    entry: Omit<PicklistEntry, "id" | "created_at" | "updated_at">,
  ): Promise<number> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    const result = await pool
      .request()
      .input("picklistId", mssql.Int, entry.picklistId)
      .input("teamNumber", mssql.Int, entry.teamNumber)
      .input("rank", mssql.Int, entry.rank)
      .input("source", mssql.NVarChar, entry.source ?? null)
      .input("notes", mssql.NVarChar, entry.notes ?? null).query(`
        INSERT INTO picklistEntries (picklistId, teamNumber, rank, source, notes)
        OUTPUT INSERTED.id
        VALUES (@picklistId, @teamNumber, @rank, @source, @notes)
      `);

    return result.recordset[0].id;
  }

  async getPicklistEntry(id: number): Promise<PicklistEntry | undefined> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    const result = await pool
      .request()
      .input("id", mssql.Int, id)
      .query<PicklistEntryRow>("SELECT * FROM picklistEntries WHERE id = @id");
    if (result.recordset.length === 0) return undefined;
    return toPicklistEntry(result.recordset[0]);
  }

  async getPicklistEntries(picklistId: number): Promise<PicklistEntry[]> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    const result = await pool
      .request()
      .input("picklistId", mssql.Int, picklistId)
      .query<PicklistEntryRow>(
        "SELECT * FROM picklistEntries WHERE picklistId = @picklistId ORDER BY rank",
      );
    return result.recordset.map(toPicklistEntry);
  }

  async updatePicklistEntry(
    id: number,
    updates: Partial<PicklistEntry>,
  ): Promise<void> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    const setParts: string[] = [];
    const request = pool.request().input("id", mssql.Int, id);

    if (updates.rank !== undefined) {
      setParts.push("rank = @rank");
      request.input("rank", mssql.Int, updates.rank);
    }
    if (updates.notes !== undefined) {
      setParts.push("notes = @notes");
      request.input("notes", mssql.NVarChar, updates.notes);
    }
    if (updates.source !== undefined) {
      setParts.push("source = @source");
      request.input("source", mssql.NVarChar, updates.source);
    }

    if (setParts.length === 0) return;

    setParts.push("updated_at = GETDATE()");
    const query = `UPDATE picklistEntries SET ${setParts.join(", ")} WHERE id = @id`;
    await request.query(query);
  }

  async deletePicklistEntry(id: number): Promise<void> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    await pool
      .request()
      .input("id", mssql.Int, id)
      .query("DELETE FROM picklistEntries WHERE id = @id");
  }

  async updatePicklistEntryRank(
    picklistId: number,
    teamNumber: number,
    newRank: number,
  ): Promise<void> {
    const pool = await this.getPool();
    const mssql = await import("mssql");

    // Update a single entry's rank
    await pool
      .request()
      .input("picklistId", mssql.Int, picklistId)
      .input("teamNumber", mssql.Int, teamNumber)
      .input("newRank", mssql.Int, newRank)
      .query(
        "UPDATE picklistEntries SET rank = @newRank, updated_at = GETDATE() WHERE picklistId = @picklistId AND teamNumber = @teamNumber",
      );
  }

  async reorderPicklistEntries(
    picklistId: number,
    entries: { teamNumber: number; rank: number }[],
  ): Promise<void> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    const tx = await pool.transaction();
    try {
      await tx.begin();

      // First, delete all entries for this picklist that are NOT in the new list.
      // This fixes the bug where moving a team between picklists left a ghost entry behind.
      if (entries.length > 0) {
        const teamNumbers = entries.map((e) => e.teamNumber);
        const placeholders = teamNumbers.map((_, i) => `@keep${i}`).join(", ");
        const deleteReq = tx
          .request()
          .input("picklistId", mssql.Int, picklistId);
        teamNumbers.forEach((tn, i) =>
          deleteReq.input(`keep${i}`, mssql.Int, tn),
        );
        await deleteReq.query(
          `DELETE FROM picklistEntries WHERE picklistId = @picklistId AND teamNumber NOT IN (${placeholders})`,
        );
      } else {
        // If empty list, delete all entries for this picklist
        await tx
          .request()
          .input("picklistId", mssql.Int, picklistId)
          .query("DELETE FROM picklistEntries WHERE picklistId = @picklistId");
      }

      // Then upsert the entries that should be present
      for (const e of entries) {
        await tx
          .request()
          .input("picklistId", mssql.Int, picklistId)
          .input("teamNumber", mssql.Int, e.teamNumber)
          .input("rank", mssql.Int, e.rank).query(`
            IF EXISTS (SELECT 1 FROM picklistEntries WHERE picklistId = @picklistId AND teamNumber = @teamNumber)
              UPDATE picklistEntries
              SET rank = @rank,
                  updated_at = GETDATE()
              WHERE picklistId = @picklistId AND teamNumber = @teamNumber
            ELSE
              INSERT INTO picklistEntries (picklistId, teamNumber, rank)
              VALUES (@picklistId, @teamNumber, @rank)
          `);
      }
      await tx.commit();
    } catch (err) {
      await tx.rollback();
      throw err;
    }
  }

  // Picklist notes
  async addPicklistNote(
    note: Omit<PicklistNote, "id" | "created_at" | "updated_at">,
  ): Promise<number> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    const result = await pool
      .request()
      .input("picklistId", mssql.Int, note.picklistId)
      .input("teamNumber", mssql.Int, note.teamNumber)
      .input("note", mssql.NVarChar, note.note || null).query(`
        INSERT INTO picklistNotes (picklistId, teamNumber, note)
        OUTPUT INSERTED.id
        VALUES (@picklistId, @teamNumber, @note)
      `);

    return result.recordset[0].id;
  }

  async getPicklistNote(id: number): Promise<PicklistNote | undefined> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    const result = await pool
      .request()
      .input("id", mssql.Int, id)
      .query<PicklistNoteRow>("SELECT * FROM picklistNotes WHERE id = @id");
    if (result.recordset.length === 0) return undefined;
    return toPicklistNote(result.recordset[0]);
  }

  async getPicklistNotes(
    picklistId: number,
    teamNumber?: number,
  ): Promise<PicklistNote[]> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    let query = "SELECT * FROM picklistNotes WHERE picklistId = @picklistId";
    let request = pool.request().input("picklistId", mssql.Int, picklistId);
    if (teamNumber !== undefined) {
      query += " AND teamNumber = @teamNumber";
      request = request.input("teamNumber", mssql.Int, teamNumber);
    }
    query += " ORDER BY created_at DESC";

    const result = await request.query<PicklistNoteRow>(query);
    return result.recordset.map(toPicklistNote);
  }

  async updatePicklistNote(
    id: number,
    updates: Partial<PicklistNote>,
  ): Promise<void> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    const setParts: string[] = [];
    const request = pool.request().input("id", mssql.Int, id);

    if (updates.note !== undefined) {
      setParts.push("note = @note");
      request.input("note", mssql.NVarChar, updates.note);
    }

    if (setParts.length === 0) return;

    setParts.push("updated_at = GETDATE()");
    const query = `UPDATE picklistNotes SET ${setParts.join(", ")} WHERE id = @id`;
    await request.query(query);
  }

  async deletePicklistNote(id: number): Promise<void> {
    const pool = await this.getPool();
    const mssql = await import("mssql");
    await pool
      .request()
      .input("id", mssql.Int, id)
      .query("DELETE FROM picklistNotes WHERE id = @id");
  }

  // User preferred partners methods
  async updateUserPreferredPartners(
    userId: string,
    preferredPartners: string[],
  ): Promise<void> {
    const pool = await this.getPool();
    const mssql = await import("mssql");

    await pool
      .request()
      .input("userId", mssql.NVarChar, userId)
      .input(
        "preferredPartners",
        mssql.NVarChar,
        JSON.stringify(preferredPartners),
      )
      .query(
        "UPDATE users SET preferredPartners = @preferredPartners, updated_at = GETDATE() WHERE id = @userId",
      );
  }

  async getUserPreferredPartners(userId: string): Promise<string[]> {
    const pool = await this.getPool();
    const mssql = await import("mssql");

    const result = await pool
      .request()
      .input("userId", mssql.NVarChar, userId)
      .query<{ preferredPartners: string | null }>(
        "SELECT preferredPartners FROM users WHERE id = @userId",
      );

    return result.recordset.length === 0
      ? []
      : parseStringArray(result.recordset[0].preferredPartners);
  }

  // Export/Import methods
  async exportData(
    year?: number,
  ): Promise<{ pitEntries: PitEntry[]; matchEntries: MatchEntry[] }> {
    const pitEntries = await this.getAllPitEntries(year);
    const matchEntries = await this.getAllMatchEntries(year);
    return { pitEntries, matchEntries };
  }

  async importData(data: {
    pitEntries?: PitEntry[];
    matchEntries?: MatchEntry[];
  }): Promise<void> {
    const pool = await this.getPool();
    const mssql = await import("mssql");

    // Append like the other providers. Deleting a year first would wipe every
    // event and program for that season, and a failed import could not undo it.
    const transaction = new mssql.Transaction(pool);
    await transaction.begin();
    try {
      for (const entry of data.pitEntries || []) {
        await this.addPitEntry(entry, transaction);
      }
      for (const entry of data.matchEntries || []) {
        await this.addMatchEntry(entry, transaction);
      }
      await transaction.commit();
    } catch (error) {
      // A failed statement may already have aborted the transaction.
      await transaction.rollback().catch(() => {});
      throw error;
    }
  }

  async resetDatabase(): Promise<void> {
    const pool = await this.getPool();

    // Clear all data from tables
    await pool.request().query("DELETE FROM pitEntries");
    await pool.request().query("DELETE FROM matchEntries");
    // await pool.request().query('DELETE FROM users');

    // Reset identity columns
    await pool.request().query("DBCC CHECKIDENT (pitEntries, RESEED, 0)");
    await pool.request().query("DBCC CHECKIDENT (matchEntries, RESEED, 0)");
  }

  // Optional sync methods (not implemented for Azure SQL)
  async syncToCloud?(): Promise<void> {
    // Not applicable for Azure SQL as it's already cloud-based
  }

  async syncFromCloud?(): Promise<void> {
    // Not applicable for Azure SQL as it's already cloud-based
  }

  /**
   * Updates one or more fields on a user record.
   * Builds a parameterized UPDATE dynamically from the provided fields so
   * callers never write SQL or handle dialect differences.
   * `updated_at` is always refreshed automatically.
   */
  async updateUser(
    id: string,
    updates: import("@/lib/types").UserUpdates,
  ): Promise<void> {
    const mssql = await import("mssql");
    const pool = await this.getPool();
    const req = pool.request().input("userId", mssql.NVarChar, id);

    const setParts: string[] = [];

    if (updates.name !== undefined) {
      setParts.push("name = @name");
      req.input("name", mssql.NVarChar, updates.name);
    }
    if (updates.username !== undefined) {
      setParts.push("username = @username");
      req.input("username", mssql.NVarChar, updates.username);
    }
    if (updates.passwordHash !== undefined) {
      // A new password signs out every existing session for the account.
      setParts.push(
        "password_hash = @passwordHash",
        "sessionVersion = sessionVersion + 1",
      );
      req.input("passwordHash", mssql.NVarChar, updates.passwordHash);
    }
    if (updates.role !== undefined) {
      setParts.push("role = @role");
      req.input("role", mssql.NVarChar, updates.role);
    }
    if (updates.avatarData !== undefined) {
      setParts.push("avatarData = @avatarData");
      req.input("avatarData", mssql.VarBinary(mssql.MAX), updates.avatarData);
    }
    if (updates.avatarMimeType !== undefined) {
      setParts.push("avatarMimeType = @avatarMimeType");
      req.input("avatarMimeType", mssql.NVarChar, updates.avatarMimeType);
    }
    if (updates.avatarUrl !== undefined) {
      setParts.push("avatarUrl = @avatarUrl");
      req.input("avatarUrl", mssql.NVarChar, updates.avatarUrl);
    }
    if (updates.pushSubscriptions !== undefined) {
      setParts.push("push_subscriptions = @pushSubscriptions");
      req.input(
        "pushSubscriptions",
        mssql.NVarChar(mssql.MAX),
        updates.pushSubscriptions,
      );
    }

    if (setParts.length === 0) return;

    setParts.push("updated_at = GETDATE()");
    await req.query(
      `UPDATE users SET ${setParts.join(", ")} WHERE id = @userId`,
    );
  }
}
