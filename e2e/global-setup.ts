/**
 * 2026-12-01 (W9-A fix2): Playwright global setup — generate auth state files.
 *
 * Creates e2e/.auth/admin.json and e2e/.auth/member.json by generating a
 * dev-login JWT and saving it as a Playwright storageState file. Both files
 * use the same JWT because the dev-auth bypass (DEV_AUTH_BYPASS=true +
 * NODE_ENV=development) creates an in-memory fallback user for any request.
 *
 * The member project requires a storageState file to start; without it
 * Playwright aborts before running any tests. This setup satisfies that
 * requirement without needing a running server.
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { SignJWT } from "jose";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUTH_DIR = path.resolve(__dirname, ".auth");

async function makeStorageState(role: "admin" | "user") {
  // 2026-12-02 (W9-A lead CI fix): fail-closed — no hardcoded secret literal
  // (gitleaks generic-api-key). CI injects JWT_SECRET via the workflow env;
  // local dev: export JWT_SECRET before running playwright.
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error(
      "JWT_SECRET is required for e2e global-setup. Set it in the environment (see e2e/.auth/README.md)."
    );
  }
  const jwtSecret = new TextEncoder().encode(secret);
  const token = await new SignJWT({
    sub: role === "admin" ? "dev-admin-001" : "dev-member-001",
    name: role === "admin" ? "Dev Admin" : "Dev Member",
    email: role === "admin" ? "admin@insureportal.dev" : "member@insureportal.dev",
    role,
    accessToken: `dev-${role}-token`,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setJti(crypto.randomUUID())
    .setIssuedAt()
    .setExpirationTime("8h")
    .sign(jwtSecret);

  return {
    cookies: [
      {
        name: "kc_session",
        value: token,
        domain: "localhost",
        path: "/",
        httpOnly: true,
        secure: false,
        sameSite: "Lax" as const,
      },
    ],
    origins: [] as { origin: string; localStorage: Record<string, string> }[],
  };
}

export default async function globalSetup() {
  fs.mkdirSync(AUTH_DIR, { recursive: true });

  const adminState = await makeStorageState("admin");
  fs.writeFileSync(
    path.join(AUTH_DIR, "admin.json"),
    JSON.stringify(adminState, null, 2)
  );

  const memberState = await makeStorageState("user");
  fs.writeFileSync(
    path.join(AUTH_DIR, "member.json"),
    JSON.stringify(memberState, null, 2)
  );
}
