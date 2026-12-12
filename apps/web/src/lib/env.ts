const REQUIRED_IN_PROD = [
  "APP_URL",
  "GITHUB_CLIENT_ID",
  "GITHUB_CLIENT_SECRET",
  "RESEND_API_KEY",
  "EMAIL_FROM",
  "TOKEN_PEPPER",
  "DATABASE_URL",
] as const;

let validated = false;

export function assertProdEnv(): void {
  if (validated) return;
  if (process.env.NEXT_PHASE === "phase-production-build") {
    validated = true;
    return;
  }
  if (process.env.NODE_ENV === "production") {
    const appUrl = process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";
    const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(appUrl);
    const required = isLocal ? (["TOKEN_PEPPER", "DATABASE_URL"] as const) : REQUIRED_IN_PROD;
    const missing = required.filter((k) => !process.env[k]?.trim());
    if (missing.length > 0) {
      throw new Error(
        `Missing required production environment variables: ${missing.join(", ")}`
      );
    }
  }
  validated = true;
}

export function getAppUrl(): string {
  assertProdEnv();
  return (
    process.env.APP_URL ||
    process.env.NEXT_PUBLIC_APP_URL ||
    "http://localhost:3000"
  ).replace(/\/$/, "");
}

export function getTokenPepper(): string {
  assertProdEnv();
  const pepper = process.env.TOKEN_PEPPER;
  if (!pepper) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("TOKEN_PEPPER is required in production");
    }
    return "dev-insecure-pepper-change-me";
  }
  return pepper;
}
