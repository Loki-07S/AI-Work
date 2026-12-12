import test from "node:test";
import assert from "node:assert/strict";
import { isSensitiveFilePath, redactDeep, redactText } from "../dist/index.js";

const FAKE_CORPUS = [
  { name: "anthropic", value: "sk-ant-api03-FakeSecretKey1234567890abcdef" },
  { name: "openai", value: "sk-proj-FakeOpenAiKey1234567890abcdef1234" },
  { name: "openai_legacy", value: "sk-FakeOpenAiKey1234567890abcdef123456" },
  { name: "github_ghp", value: "ghp_FakeGitHubToken1234567890abcdef1234" },
  { name: "github_gho", value: "gho_FakeGitHubOAuth1234567890abcdef1234" },
  { name: "github_ghu", value: "ghu_FakeGitHubUser1234567890abcdef12345" },
  { name: "github_ghs", value: "ghs_FakeGitHubServer1234567890abcdef123" },
  { name: "github_pat", value: "github_pat_11ABCDEFG_FakeFineGrainedToken1234567890" },
  { name: "aws_access", value: "AKIAIOSFODNN7EXAMPLE" },
  { name: "aws_secret", line: 'aws_secret_access_key = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"', secret: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" },
  { name: "stripe_sk_live", value: "sk_" + "live_FakeStripeKey1234567890abcdef" },
  { name: "stripe_sk_test", value: "sk_test_FakeStripeTest1234567890abcdef" },
  { name: "stripe_rk", value: "rk_" + "live_FakeStripeRest1234567890abcdef" },
  { name: "stripe_whsec", value: "whsec_FakeWebhookSecret1234567890abcdef" },
  { name: "slack", value: "xoxb-" + "123456789012-1234567890123-FakeSlackToken" },
  { name: "google", value: "AIzaSyFakeGoogleApiKey1234567890abcdefgh" },
  { name: "jwt", value: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEyMyJ9.FakeSignature1234567890" },
  {
    name: "pem",
    value: "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAFakeKeyMaterial\n-----END RSA PRIVATE KEY-----",
    secret: "MIIEowIBAAKCAQEAFakeKeyMaterial",
  },
  { name: "bearer", line: "Authorization: Bearer FakeBearerTokenValue12345", secret: "FakeBearerTokenValue12345" },
  { name: "postgres", value: "postgres://admin:SuperSecretPass123@db.example.com:5432/prod", secret: "SuperSecretPass123" },
  { name: "mongodb", value: "mongodb+srv://appuser:MongoPass999@cluster0.example.net/db", secret: "MongoPass999" },
  { name: "redis", value: "redis://default:RedisSecret777@cache.example.com:6379", secret: "RedisSecret777" },
  { name: "mysql", value: "mysql://root:MySqlPass888@127.0.0.1:3306/app", secret: "MySqlPass888" },
  { name: "kv_env", line: "MY_CUSTOM_PASSWORD=FakeEnvPassword123", secret: "FakeEnvPassword123" },
  { name: "kv_json", line: '{"client_secret": "FakeJsonSecretValue123"}', secret: "FakeJsonSecretValue123" },
];

test("redacts every pattern in the fake secret corpus", () => {
  for (const item of FAKE_CORPUS) {
    const input = item.line ?? `Here is ${item.value} in text`;
    const secret = item.secret ?? item.value;
    const res = redactText(input);
    assert.ok(res.count >= 1, `expected redaction for ${item.name}`);
    assert.ok(!res.text.includes(secret), `secret leaked for ${item.name}: ${res.text}`);
    assert.match(res.text, /\[REDACTED:[a-z_]+\]/);
  }
});

test("leaves normal text, paths, SHAs, UUIDs, ULIDs, and semvers unchanged", () => {
  const normal = [
    "C:\\Users\\Lokesh\\AI work\\aiwork\\apps\\web\\src\\app\\api\\dashboard\\route.ts",
    "/c:/Users/Lokesh/AI work/aiwork/packages/core/src/types.ts",
    "commit 7cb73bc and e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    "uuid 289858b8-1acf-4e9e-873b-9fc50f6e8077 and ulid 01M6DTSJCGVW5FAXKG4NAR61JT",
    "version v20.20.2 and next@14.2.35",
    "const apiKey = getTokenCount(userFromAuthHeader); secretKey: boolean = false;",
  ].join("\n");

  const res = redactText(normal);
  assert.equal(res.count, 0);
  assert.equal(res.text, normal);
});

test("redaction is idempotent and does not double-count", () => {
  const input = FAKE_CORPUS.map((c) => c.line ?? c.value).join("\n");
  const first = redactText(input);
  assert.ok(first.count >= FAKE_CORPUS.length);

  const second = redactText(first.text);
  assert.equal(second.text, first.text);
  assert.equal(second.count, 0);
});

test("redactDeep walks objects and arrays without mutating input", () => {
  const original = {
    prompt: "use sk-ant-api03-FakeSecretKey1234567890abcdef",
    nested: ["ghp_FakeGitHubToken1234567890abcdef1234", { db: "postgres://u:p@host/db" }],
  };
  const snapshot = JSON.stringify(original);
  const res = redactDeep(original);
  assert.equal(JSON.stringify(original), snapshot, "input must not be mutated");
  assert.equal(res.count, 3);
  const out = JSON.stringify(res.value);
  assert.ok(!out.includes("FakeSecretKey1234567890abcdef"));
  assert.ok(!out.includes("FakeGitHubToken1234567890abcdef1234"));
  assert.ok(!out.includes("postgres://u:p@host/db"));
});

test("isSensitiveFilePath matches env, keys, pem, secrets/, credentials*", () => {
  assert.equal(isSensitiveFilePath(".env"), true);
  assert.equal(isSensitiveFilePath("apps/web/.env.local"), true);
  assert.equal(isSensitiveFilePath("C:\\certs\\server.pem"), true);
  assert.equal(isSensitiveFilePath("/app/private.key"), true);
  assert.equal(isSensitiveFilePath("config/secrets/prod.json"), true);
  assert.equal(isSensitiveFilePath("credentials.json"), true);
  assert.equal(isSensitiveFilePath("apps/web/src/app/dashboard/page.tsx"), false);
});

test("performance: 1 MB input completes fast and redacts secrets across chunks", () => {
  const filler = "normal log line without secrets 01M6DTSJCGVW5FAXKG4NAR61JT\n".repeat(17000);
  const big = `${filler}\nsk-ant-api03-FakeSecretKey1234567890abcdef\n${filler.slice(0, 1000)}`;
  assert.ok(big.length > 1_000_000);

  const t0 = performance.now();
  const res = redactText(big);
  const elapsedMs = performance.now() - t0;

  assert.equal(res.count, 1);
  assert.ok(!res.text.includes("FakeSecretKey1234567890abcdef"));
  assert.ok(elapsedMs < 500, `expected <500ms, got ${elapsedMs.toFixed(1)}ms`);
});
