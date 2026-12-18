import { describe, expect, it } from "vitest";
import { defaultConfig, defaultJavaConfig, parseForjaConfig, type ForjaConfig } from "../src/config/schema.js";
import { planRecipes } from "../src/engine/planner.js";
import { renderProject } from "../src/engine/renderer.js";
import { nextSteps } from "../src/engine/postinstall.js";

async function files(config: ForjaConfig) {
  const { vol } = await renderProject(config, planRecipes(config));
  const all = vol.toJSON() as Record<string, string>;
  return (path: string) => all[`/${path}`];
}

const withE2e = (config: ForjaConfig) => parseForjaConfig({ ...config, tests: [...config.tests, "e2e-web"] });

describe("--tests e2e-web", () => {
  it("node with sessions: Playwright in apps/web, the smoke test and the sign-in flow", async () => {
    const config = withE2e(defaultConfig("acme"));
    const file = await files(config);
    const web = JSON.parse(file("apps/web/package.json"));
    expect(web.devDependencies["@playwright/test"]).toBe("~1.63.0");
    expect(web.scripts["test:e2e"]).toBe("playwright test");
    expect(JSON.parse(file("package.json")).scripts["test:e2e"]).toBe("npm run test:e2e --workspace apps/web");
    expect(file("apps/web/e2e/smoke.spec.ts")).toContain('toContainText("acme")');
    expect(file("apps/web/e2e/auth.spec.ts")).toContain('getByRole("button", { name: "Create account" })');
    expect(file("apps/web/e2e/tasks.spec.ts")).toBeUndefined();
    // Node needs no API server: only the web app is started.
    expect(file("apps/web/playwright.config.ts")).not.toContain("dev:api");
    expect(nextSteps(config, true).join("\n")).toContain("npx playwright install chromium");
  });

  it("with Specgate, BDD: playwright-bdd runs the feature files Specgate writes, their steps in e2e/steps", async () => {
    const config = parseForjaConfig({ ...withE2e(defaultConfig("acme")), extras: ["specgate"] });
    const file = await files(config);
    const web = JSON.parse(file("apps/web/package.json"));
    expect(web.devDependencies["playwright-bdd"]).toBe("~9.2.1");
    expect(web.scripts["test:bdd"]).toBe("bddgen && playwright test --project=bdd");
    expect(web.scripts["test:e2e"]).toBe("playwright test --project=e2e");
    expect(JSON.parse(file("package.json")).scripts["test:bdd"]).toBe("npm run test:bdd --workspace apps/web --");
    const pw = file("apps/web/playwright.config.ts");
    expect(pw).toContain('features: "../../features/**/*.feature"');
    expect(pw).toContain('missingSteps: "fail-on-run"');
    expect(pw).toContain('featuresRoot: "../../features"');
    expect(pw).toContain('name: "bdd", testDir: bddTestDir');
    expect(file("apps/web/e2e/steps/steps.ts")).toContain("createBdd()");
    expect(file(".gitignore")).toContain(".features-gen/");
    // Specgate's evidence pages: a screenshot, a video and a trace of every scenario (specgate doctor asks for them).
    expect(pw).toContain('use: { baseURL, screenshot: "on", video: "on", trace: "on" }');
  });

  it("with Specgate on a Java backend, the web app's API calls are recorded for the evidence", async () => {
    const config = parseForjaConfig({ ...withE2e(defaultJavaConfig("shop", "spring")), auth: "none", extras: ["specgate"] });
    const api = (await files(config))("apps/web/lib/api.ts");
    expect(api).toContain("process.env.SPECGATE_HTTP_LOG");
    expect(api).toContain('record(init.method ?? "GET", path, res.status, started);');
    const plain = parseForjaConfig({ ...withE2e(defaultJavaConfig("shop", "spring")), auth: "none", extras: [] });
    const without = (await files(plain))("apps/web/lib/api.ts");
    expect(without).not.toContain("SPECGATE_HTTP_LOG");
    expect(without).not.toContain("node:fs");
    // What Playwright writes stays out of git, as on a Node project.
    const ignored = (await files(config))(".gitignore");
    for (const dir of ["test-results/", "playwright-report/", ".features-gen/"]) expect(ignored).toContain(dir);
  });

  it("ESLint skips what the browser tests write, as git does", async () => {
    const file = await files(parseForjaConfig({ ...withE2e(defaultConfig("acme")), extras: ["lint", "specgate"] }));
    for (const dir of [".features-gen", "test-results", "playwright-report"]) {
      expect(file(".gitignore")).toContain(`${dir}/`);
      expect(file("eslint.config.mjs")).toContain(`"**/${dir}/**"`);
    }
  });

  it("without Specgate, no BDD", async () => {
    const file = await files(withE2e(defaultConfig("acme")));
    expect(JSON.parse(file("apps/web/package.json")).devDependencies["playwright-bdd"]).toBeUndefined();
    expect(file("apps/web/e2e/steps/steps.ts")).toBeUndefined();
    expect(file("apps/web/playwright.config.ts")).toContain('use: { baseURL, trace: "retain-on-failure" }');
  });

  it("node without auth: the smoke test only", async () => {
    const file = await files(withE2e(parseForjaConfig({ ...defaultConfig("acme"), auth: "none", platforms: ["web"] })));
    expect(file("apps/web/e2e/smoke.spec.ts")).toBeTruthy();
    expect(file("apps/web/e2e/auth.spec.ts")).toBeUndefined();
  });

  for (const backend of ["spring", "quarkus"] as const) {
    it(`${backend}: Playwright starts the API too, and drives Keycloak`, async () => {
      const file = await files(withE2e(parseForjaConfig(defaultJavaConfig("shop", backend))));
      const config = file("apps/web/playwright.config.ts");
      expect(config).toContain('command: "npm run dev:api"');
      expect(config).toContain(backend === "spring" ? "8080/actuator/health" : "8080/q/health");
      const tasks = file("apps/web/e2e/tasks.spec.ts");
      expect(tasks).toContain('locator("#kc-login")');
      expect(tasks).toContain('"Mark as done"');
    });
  }

  it("java without auth: the task flow, no Keycloak", async () => {
    const file = await files(withE2e(parseForjaConfig({ ...defaultJavaConfig("shop", "spring"), auth: "none" })));
    const tasks = file("apps/web/e2e/tasks.spec.ts");
    expect(tasks).toContain('"Go to my tasks"');
    expect(tasks).not.toContain("kc-login");
  });

  it("the generated CI runs it, after the stack it needs", async () => {
    const node = await files(parseForjaConfig({ ...withE2e(defaultConfig("acme")), extras: ["ci"] }));
    expect(node(".github/workflows/ci.yml")).toContain("npm run test:e2e");
    expect(node(".github/workflows/ci.yml")).not.toContain("docker compose up");
    const java = await files(parseForjaConfig({ ...withE2e(defaultJavaConfig("shop", "spring")), extras: ["ci"] }));
    expect(java(".github/workflows/ci.yml")).toMatch(/docker compose up -d --wait[\s\S]*npm run test:e2e/);
  });

  it("is off by default", async () => {
    const file = await files(parseForjaConfig(defaultConfig("acme")));
    expect(file("apps/web/playwright.config.ts")).toBeUndefined();
  });
});

describe("npm run arch: the architecture check Specgate's gate runs", () => {
  it("node: a dependency-free script with the core's rules", async () => {
    const file = await files(parseForjaConfig(defaultConfig("acme")));
    expect(JSON.parse(file("package.json")).scripts.arch).toBe("node scripts/check-architecture.mjs");
    expect(file("scripts/check-architecture.mjs")).toMatch(/react-native\|expo/);
  });

  it("java with ArchUnit: the ArchitectureTest alone; without it, no script", async () => {
    const java = await files(parseForjaConfig(defaultJavaConfig("shop", "spring")));
    expect(JSON.parse(java("package.json")).scripts.arch).toMatch(/-Dtest=ArchitectureTest/);
    const none = await files(parseForjaConfig({ ...defaultJavaConfig("shop", "quarkus"), archunit: false }));
    expect(JSON.parse(none("package.json")).scripts.arch).toBeUndefined();
  });

  it("the next steps set arch_cmd when forja could not", () => {
    const steps = nextSteps(parseForjaConfig({ ...defaultConfig("acme"), extras: ["specgate"] }), true);
    expect(steps).toContain('npx specgate config set arch_cmd "npm run arch"');
  });
});
