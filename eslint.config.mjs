import nextVitals from "eslint-config-next/core-web-vitals";
import nextTypeScript from "eslint-config-next/typescript";

const eslintConfig = [...nextVitals, ...nextTypeScript];

const projectConfig = [...eslintConfig, {
  ignores: [".runtime/**", "docs/examples/**", "test-results/**", "playwright-report/**"],
}, {
  rules: {
    "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_" }],
  },
}];

export default projectConfig;
