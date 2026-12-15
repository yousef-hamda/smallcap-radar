import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    ".local-data/**",
    "next-env.d.ts",
    // Local security-patched upstream dependency; linting its CommonJS source
    // with application-specific rules creates noise unrelated to our code.
    "vendor/braces/**",
    ".verification/**",
    "output/playwright/**",
  ]),
  {
    files: ["app/**/*.{ts,tsx}", "lib/**/*.ts"],
    rules: {
      // Provider payloads and Cloudflare bindings are runtime-validated at the
      // boundary; their upstream JSON shapes are intentionally open-ended.
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
  {
    files: ["components/ui/**/*.{ts,tsx}", "hooks/use-mobile.ts"],
    rules: {
      // These files are vendored verbatim from shadcn@4.17.0. Keep the
      // registry source intact while applying the stricter rules to Site code.
      "@typescript-eslint/no-unused-vars": "off",
      "react-hooks/purity": "off",
      "react-hooks/set-state-in-effect": "off",
    },
  },
]);

export default eslintConfig;
