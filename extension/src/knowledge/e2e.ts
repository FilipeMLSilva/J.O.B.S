// The ONE list of end-to-end frameworks J.O.B.S recognises, and how a repository's own files give each away. The Tests step
// (devagent/pipeline/e2e.ts: write the E2E specs in the framework that is there) and setup (devagent/pipeline/checkTools.ts: propose the E2E check command) both read it, so they
// never disagree. Field case: the field app's Detox setup (with jest-cucumber feature files) was known to one and not the other. Read only, never
// throws, nothing is run. Pure; the files come through a port. No `vscode` import.

export type E2ePlatform = 'web' | 'mobile' | 'ios' | 'android' | 'flutter' | 'api' | 'any';

export interface E2eSpec {
  name: string;
  platform: E2ePlatform;
  /** Needs a simulator, an emulator or a device, and a built app: never proposed as an automatic check. */
  device?: true;
  /** Still found in repositories, no longer maintained. */
  legacy?: true;
  /** Config files, relative to the repository root. */
  configs?: readonly string[];
  /** A folder that by itself is the setup (`.maestro/`). */
  dirs?: readonly string[];
  /** package.json dependencies. */
  npm?: readonly string[];
  /** A top-level package.json key that holds its config (`"detox": {...}`). */
  pkgKey?: string;
  /** Python, Ruby, Dart, JVM (Gradle, Maven), Apple (CocoaPods), .NET and PHP (Composer) package names or coordinates. */
  py?: readonly string[];
  gem?: readonly string[];
  pub?: readonly string[];
  jvm?: readonly string[];
  pod?: readonly string[];
  nuget?: readonly string[];
  php?: readonly string[];
  /** Files of this kind under one of these folders (`.robot` suites): a listing is needed. */
  files?: { ext: RegExp; in: readonly string[] };
  /** Reported instead of this one when both are found (a Selenium wrapper over plain Selenium). */
  yieldsTo?: readonly string[];
  /** A dependency counts only when one of these folders is there too (a library that is also used outside tests). */
  depNeeds?: readonly string[];
  /** Where its specs live and how they are named, for the writer. */
  specs: string;
  /** How it is run, as its docs give it. */
  run: string;
  /** The command setup may propose as a check (an allowed program, no device, no arguments to guess); absent: only a package script that runs it. */
  check?: readonly [program: string, args: string];
  /** The word a package script that runs it contains. */
  cli?: RegExp;
}

/** BDD layers that drive an E2E framework: they change how specs are written (Gherkin `.feature` files and step definitions), not what runs them. */
export interface BddSpec {
  name: string;
  npm?: readonly string[];
  py?: readonly string[];
  gem?: readonly string[];
  jvm?: readonly string[];
  nuget?: readonly string[];
  php?: readonly string[];
}

const ext = (base: string, exts: readonly string[]): string[] => exts.map((e) => `${base}.${e}`);
const JS = ['ts', 'js', 'mjs', 'cjs', 'mts', 'cts'];

export const E2E_CATALOG: readonly E2eSpec[] = [
  // --- web
  { name: 'Playwright', platform: 'web', configs: [...ext('playwright.config', JS), ...ext('playwright-ct.config', JS)], npm: ['@playwright/test'], py: ['pytest-playwright'], jvm: ['com.microsoft.playwright'], nuget: ['Microsoft.Playwright.NUnit', 'Microsoft.Playwright.MSTest', 'Microsoft.Playwright.Xunit'], specs: 'the testDir of playwright.config (often tests/ or e2e/), *.spec.ts', run: 'npx playwright test', check: ['playwright', 'test'], cli: /\bplaywright\b/ },
  { name: 'Cypress', platform: 'web', configs: [...ext('cypress.config', JS), 'cypress.json'], dirs: ['cypress'], npm: ['cypress'], specs: 'cypress/e2e/**/*.cy.{js,ts} (cypress/integration/ before Cypress 10), support in cypress/support/', run: 'npx cypress run', check: ['cypress', 'run'], cli: /\bcypress\b/ },
  { name: 'WebdriverIO', platform: 'web', configs: [...ext('wdio.conf', JS), ...ext('wdio.config', JS)], npm: ['@wdio/cli'], specs: 'the specs glob of wdio.conf (often test/specs/ or e2e/), *.e2e.ts or *.spec.ts', run: 'npx wdio run wdio.conf.ts', cli: /\bwdio\b/ },
  { name: 'TestCafe', platform: 'web', configs: ['.testcaferc.json', '.testcaferc.js', '.testcaferc.cjs'], npm: ['testcafe'], specs: 'the src of .testcaferc or tests/, fixtures with test() calls', run: 'npx testcafe chrome:headless tests/', cli: /\btestcafe\b/ },
  { name: 'Nightwatch', platform: 'web', configs: [...ext('nightwatch.conf', JS), 'nightwatch.json'], npm: ['nightwatch'], specs: 'the src_folders of nightwatch.conf (often test/ or nightwatch/)', run: 'npx nightwatch', check: ['nightwatch', ''], cli: /\bnightwatch\b/ },
  { name: 'CodeceptJS', platform: 'web', configs: ext('codecept.conf', JS), npm: ['codeceptjs'], specs: 'the tests glob of codecept.conf, *_test.js with Scenario()', run: 'npx codeceptjs run', check: ['codeceptjs', 'run'], cli: /\bcodeceptjs\b/ },
  { name: 'Puppeteer', platform: 'web', configs: ['jest-puppeteer.config.js', 'jest-puppeteer.config.cjs'], npm: ['jest-puppeteer', 'jest-environment-puppeteer'], specs: 'Jest specs using the page global (jest-puppeteer preset)', run: 'the repository\'s Jest command', cli: /\bpuppeteer\b/ },
  { name: 'Taiko', platform: 'web', npm: ['taiko'], depNeeds: ['specs', 'tests', 'e2e'], specs: 'specs/ (with Gauge) or the test folder', run: 'gauge run specs', cli: /\b(taiko|gauge)\b/ },
  { name: 'Protractor', platform: 'web', legacy: true, configs: ['protractor.conf.js', 'protractor.conf.ts', 'e2e/protractor.conf.js'], npm: ['protractor'], specs: 'e2e/src/**/*.e2e-spec.ts (the Angular CLI layout)', run: 'npx protractor protractor.conf.js', cli: /\bprotractor\b/ },
  { name: 'Selenium WebDriver', platform: 'web', npm: ['selenium-webdriver'], py: ['selenium'], gem: ['selenium-webdriver'], jvm: ['org.seleniumhq.selenium'], nuget: ['Selenium.WebDriver'], yieldsTo: ['Selenide', 'Capybara', 'Serenity BDD', 'SeleniumBase', 'Robot Framework', 'Katalon', 'Laravel Dusk', 'Nightwatch', 'WebdriverIO', 'CodeceptJS', 'Protractor', 'Appium'], depNeeds: ['e2e', 'tests', 'test', 'spec', 'features', 'src/test'], specs: 'the repository\'s test folder, driven by its own test runner', run: 'the repository\'s test runner' },
  { name: 'SeleniumBase', platform: 'web', py: ['seleniumbase'], specs: 'test_*.py using BaseCase or the sb fixture', run: 'pytest' },
  { name: 'Selenide', platform: 'web', configs: ['selenide.properties', 'src/test/resources/selenide.properties'], jvm: ['com.codeborne:selenide', 'com.codeborne'], specs: 'src/test/java with open() and $() calls', run: './gradlew test or mvn test' },
  { name: 'Capybara', platform: 'web', gem: ['capybara'], specs: 'spec/system/ or spec/features/ (RSpec), or features/ (Cucumber)', run: 'bundle exec rspec spec/system' },
  { name: 'Laravel Dusk', platform: 'web', php: ['laravel/dusk'], specs: 'tests/Browser/ (DuskTestCase)', run: 'php artisan dusk' },
  { name: 'Codeception', platform: 'web', configs: ['codeception.yml', 'codeception.dist.yml'], php: ['codeception/codeception'], specs: 'tests/Acceptance/*Cest.php', run: 'vendor/bin/codecept run' },
  { name: 'Behat', platform: 'web', configs: ['behat.yml', 'behat.yml.dist', 'behat.dist.yml'], php: ['behat/behat'], specs: 'features/*.feature with features/bootstrap/FeatureContext.php', run: 'vendor/bin/behat' },
  { name: 'Serenity BDD', platform: 'web', configs: ['serenity.conf', 'serenity.properties'], jvm: ['net.serenity-bdd'], specs: 'src/test/java and src/test/resources/features', run: 'mvn verify or ./gradlew test aggregate' },
  { name: 'Robot Framework', platform: 'any', configs: ['robot.toml'], py: ['robotframework'], files: { ext: /\.robot$/, in: ['', 'tests', 'test', 'robot', 'atest', 'e2e'] }, specs: '*.robot suites (often tests/ or robot/)', run: 'robot tests/', cli: /\brobot\b/ },
  { name: 'Gauge', platform: 'any', npm: ['@getgauge/cli'], py: ['getgauge'], jvm: ['com.thoughtworks.gauge'], depNeeds: ['specs'], specs: 'specs/*.spec (Markdown) with step implementations', run: 'gauge run specs', cli: /\bgauge\b/ },
  { name: 'Karate', platform: 'api', configs: ['karate-config.js', 'src/test/java/karate-config.js', 'src/test/resources/karate-config.js'], jvm: ['com.intuit.karate', 'io.karatelabs'], specs: '*.feature files beside their JUnit runner in src/test/java', run: 'mvn test or ./gradlew test' },
  // --- mobile
  { name: 'Detox', platform: 'mobile', device: true, configs: ['.detoxrc.js', '.detoxrc.json', '.detoxrc', '.detoxrc.cjs', 'detox.config.js', 'detox.config.cjs', 'detox.config.json'], pkgKey: 'detox', npm: ['detox'], depNeeds: ['e2e'], specs: 'e2e/ (its own Jest config, e2e/jest.config.js), *.test.js or *.e2e.js, element(by.id(...)) selectors on testID props', run: 'detox build -c <configuration>, then detox test -c <configuration>', cli: /\bdetox\b/ },
  { name: 'Appium', platform: 'mobile', device: true, configs: ['.appiumrc.json', '.appiumrc.yaml', '.appiumrc.yml', '.appiumrc.js', '.appiumrc.cjs', 'appium.config.js', 'appium.config.cjs'], npm: ['@wdio/appium-service'], py: ['Appium-Python-Client'], gem: ['appium_lib'], jvm: ['io.appium'], nuget: ['Appium.WebDriver'], specs: 'the repository\'s test folder, driven by WebdriverIO or its test runner, with accessibility-id selectors', run: 'an Appium server, then the test runner', cli: /\bappium\b/ },
  { name: 'Maestro', platform: 'mobile', device: true, dirs: ['.maestro'], specs: '.maestro/*.yaml flows (appId, then steps)', run: 'maestro test .maestro', cli: /\bmaestro\b/ },
  // An androidTest/ folder alone is not Espresso: Detox keeps its DetoxTest.java there, and plain instrumented unit tests live there too.
  { name: 'Espresso', platform: 'android', device: true, jvm: ['androidx.test.espresso', 'com.android.support.test.espresso'], specs: 'app/src/androidTest/java (instrumented tests with onView())', run: './gradlew connectedAndroidTest' },
  { name: 'Kaspresso', platform: 'android', device: true, jvm: ['com.kaspersky.android-components:kaspresso', 'com.kaspersky.android-components'], specs: 'app/src/androidTest (TestCase with Screen objects)', run: './gradlew connectedAndroidTest' },
  { name: 'Compose UI test', platform: 'android', device: true, jvm: ['androidx.compose.ui:ui-test-junit4'], specs: 'app/src/androidTest (createComposeRule())', run: './gradlew connectedAndroidTest' },
  { name: 'UI Automator', platform: 'android', device: true, jvm: ['androidx.test.uiautomator'], specs: 'app/src/androidTest (UiDevice)', run: './gradlew connectedAndroidTest' },
  { name: 'XCUITest', platform: 'ios', device: true, specs: 'the <App>UITests target (XCTestCase with XCUIApplication)', run: 'xcodebuild test -scheme <App> -destination \'platform=iOS Simulator,name=...\'' },
  { name: 'EarlGrey', platform: 'ios', device: true, pod: ['EarlGrey'], specs: 'the UI test target (EarlGrey matchers)', run: 'xcodebuild test -scheme <App> -destination ...' },
  { name: 'Flutter integration_test', platform: 'flutter', device: true, pub: ['integration_test'], specs: 'integration_test/*_test.dart (IntegrationTestWidgetsFlutterBinding)', run: 'flutter test integration_test' },
  { name: 'Patrol', platform: 'flutter', device: true, dirs: ['patrol_test'], pub: ['patrol'], specs: 'patrol_test/ or integration_test/ (patrolTest())', run: 'patrol test', cli: /\bpatrol\b/ },
  { name: 'Xamarin.UITest', platform: 'mobile', device: true, legacy: true, nuget: ['Xamarin.UITest'], specs: 'the UITests project (*.cs)', run: 'dotnet test on the UITests project' },
  { name: 'Calabash', platform: 'mobile', device: true, legacy: true, gem: ['calabash-android', 'calabash-cucumber'], specs: 'features/*.feature with step definitions', run: 'calabash-android run <apk>' },
  // --- desktop and hosted
  { name: 'Spectron', platform: 'web', legacy: true, npm: ['spectron'], specs: 'test/*.js driving the Electron app', run: 'the repository\'s Mocha or Jest command' },
  { name: 'Katalon', platform: 'any', dirs: ['Object Repository'], specs: 'Test Cases/ and Test Suites/ (Katalon Studio project)', run: 'katalonc -runMode=console -projectPath=... -testSuitePath=...' },
  { name: 'Testim', platform: 'web', npm: ['@testim/testim-cli'], specs: 'kept in Testim\'s cloud: the repository only starts them', run: 'testim --token ... --project ...', cli: /\btestim\b/ },
];

export const BDD_CATALOG: readonly BddSpec[] = [
  { name: 'jest-cucumber', npm: ['jest-cucumber'] },
  { name: 'WebdriverIO Cucumber', npm: ['@wdio/cucumber-framework'] },
  { name: 'Cypress Cucumber', npm: ['@badeball/cypress-cucumber-preprocessor', 'cypress-cucumber-preprocessor'] },
  { name: 'playwright-bdd', npm: ['playwright-bdd'] },
  { name: 'Cucumber', npm: ['@cucumber/cucumber', 'cucumber'], gem: ['cucumber'], jvm: ['io.cucumber'] },
  { name: 'Reqnroll', nuget: ['Reqnroll'] },
  { name: 'SpecFlow', nuget: ['SpecFlow'] },
  { name: 'behave', py: ['behave'] },
  { name: 'pytest-bdd', py: ['pytest-bdd'] },
];

/** What the detector may read, relative to the repository root. `list` is optional (a folder listing finds `<App>UITests` targets). */
export interface CatalogFiles {
  has(rel: string): Promise<boolean>;
  read(rel: string): Promise<string | undefined>;
  list?(rel: string): Promise<string[]>;
}

export interface E2eFound {
  spec: E2eSpec;
  /** What gave it away ("cypress.config.ts", "e2e/ with detox in package.json"). */
  evidence: string;
  /** The BDD layers next to it ("jest-cucumber"). */
  bdd: string[];
}

const MANIFESTS = {
  py: ['requirements.txt', 'requirements-dev.txt', 'requirements_dev.txt', 'dev-requirements.txt', 'requirements-test.txt', 'pyproject.toml', 'Pipfile', 'setup.cfg', 'setup.py'],
  gem: ['Gemfile'],
  pub: ['pubspec.yaml'],
  jvm: ['build.gradle', 'build.gradle.kts', 'app/build.gradle', 'app/build.gradle.kts', 'android/app/build.gradle', 'android/app/build.gradle.kts', 'gradle/libs.versions.toml', 'android/gradle/libs.versions.toml', 'pom.xml'],
  pod: ['Podfile', 'ios/Podfile'],
  nuget: ['Directory.Packages.props', 'packages.config'],
  php: ['composer.json'],
} as const;

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A package name as a whole word in a manifest's text (not a longer name that starts with it). */
const named = (text: string, name: string): boolean => new RegExp(`(^|[^\\w.-])${esc(name)}(?![\\w-])`, 'im').test(text);

async function safe<T>(p: Promise<T> | undefined, fallback: T): Promise<T> {
  try {
    return (await p) ?? fallback;
  } catch {
    return fallback;
  }
}

/** The E2E frameworks a repository uses, each once, in the catalogue's order, from its root files. Never throws. */
export async function detectFromCatalog(f: CatalogFiles): Promise<E2eFound[]> {
  try {
    const has = (rel: string): Promise<boolean> => safe(f.has(rel), false);
    const read = (rel: string): Promise<string | undefined> => safe(f.read(rel), undefined);
    const list = (rel: string): Promise<string[]> => safe(f.list?.(rel), [] as string[]);
    const pkgText = await read('package.json');
    let pkg: { dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown>; [k: string]: unknown } = {};
    try {
      pkg = pkgText ? JSON.parse(pkgText) : {};
    } catch {
      // an unreadable package.json says nothing; config files still count
    }
    const deps = new Set(Object.keys({ ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) }));
    const texts = Object.fromEntries(await Promise.all(Object.entries(MANIFESTS).map(async ([k, files]) => [k, (await Promise.all(files.map(async (n) => ((await read(n)) ? `${n}\n${await read(n)}` : '')))).join('\n')]))) as Record<keyof typeof MANIFESTS, string>;
    const roots = await list('');
    // .NET projects at the root (a listing is needed to find them)
    for (const n of roots.filter((x) => /\.(cs|fs|vb)proj$/i.test(x))) texts.nuget += `\n${(await read(n)) ?? ''}`;
    const where = (kind: keyof typeof MANIFESTS): string => (kind === 'jvm' ? 'the Gradle or Maven build' : kind === 'py' ? 'the Python manifests' : kind === 'gem' ? 'the Gemfile' : kind === 'pub' ? 'pubspec.yaml' : kind === 'pod' ? 'the Podfile' : kind === 'php' ? 'composer.json' : 'the .NET project');
    const depHit = (s: { npm?: readonly string[]; py?: readonly string[]; gem?: readonly string[]; pub?: readonly string[]; jvm?: readonly string[]; pod?: readonly string[]; nuget?: readonly string[]; php?: readonly string[] }): string | undefined => {
      const n = s.npm?.find((d) => deps.has(d));
      if (n) return `${n} in package.json`;
      for (const kind of ['py', 'gem', 'pub', 'jvm', 'pod', 'nuget', 'php'] as const) {
        const hit = s[kind]?.find((d) => texts[kind] && (kind === 'jvm' ? texts.jvm.includes(d) : named(texts[kind], d)));
        if (hit) return `${hit} in ${where(kind)}`;
      }
      return undefined;
    };
    const out: E2eFound[] = [];
    for (const spec of E2E_CATALOG) {
      let evidence: string | undefined;
      for (const c of spec.configs ?? []) {
        if (await has(c)) {
          evidence = c;
          break;
        }
      }
      if (!evidence && spec.pkgKey && pkg[spec.pkgKey] && typeof pkg[spec.pkgKey] === 'object') evidence = `"${spec.pkgKey}" in package.json`;
      if (!evidence) {
        const dep = depHit(spec);
        if (dep) {
          if (!spec.depNeeds) evidence = dep;
          else {
            for (const d of spec.depNeeds) {
              if (await has(d)) {
                evidence = `${d}/ with ${dep}`;
                break;
              }
            }
          }
        }
      }
      if (!evidence) {
        for (const d of spec.dirs ?? []) {
          if (await has(d)) {
            evidence = `${d}/`;
            break;
          }
        }
      }
      if (!evidence && spec.files) {
        for (const d of spec.files.in) {
          const hit = (d === '' ? roots : await list(d)).find((n) => spec.files!.ext.test(n));
          if (hit) {
            evidence = d ? `${d}/${hit}` : hit;
            break;
          }
        }
      }
      if (!evidence && spec.name === 'XCUITest') {
        const ui = [...roots.map((n) => n), ...(await list('ios')).map((n) => `ios/${n}`)].find((n) => /UITests$/.test(n));
        if (ui) evidence = `${ui}/`;
      }
      if (evidence) out.push({ spec, evidence, bdd: [] });
    }
    const bdd = BDD_CATALOG.filter((b) => depHit(b) !== undefined).map((b) => b.name);
    const names = new Set(out.map((o) => o.spec.name));
    const kept = out.filter((o) => !o.spec.yieldsTo?.some((n) => names.has(n)));
    for (const o of kept) o.bdd = bdd;
    return kept;
  } catch {
    return [];
  }
}

/** One plain line for the writer: where the specs live and how they run, the BDD layer, and a device note. */
export function e2eHint(found: Pick<E2eFound, 'spec' | 'bdd'>): string {
  const s = found.spec;
  const bdd = found.bdd.length ? `; written as Gherkin .feature files with step definitions (${found.bdd.join(', ')})` : '';
  return `specs: ${s.specs}${bdd}; run: ${s.run}${s.device ? ' (needs a simulator, emulator or device and a built app)' : ''}${s.legacy ? '; legacy, no longer maintained' : ''}`;
}
