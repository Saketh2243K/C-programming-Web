const { test, expect } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;
const fs = require('node:fs/promises');

async function createWorkspaceFile(page, name) {
  await page.locator('#new-file-btn').click();
  await page.locator('#new-file-input').fill(name);
  await page.locator('#new-file-input').press('Enter');
}

const helloSource = '#include <stdio.h>\nint main(void) { printf("Hello, World from KRYTH CStudio!\\n"); return 0; }\n';

async function createHelloProgram(page, name = 'hello.c') {
  await createWorkspaceFile(page, name);
  await page.locator('#code-input').fill(helloSource);
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
});

test('builds and initializes the editor without runtime errors', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto('/');

  await expect(page).toHaveTitle(/KRYTH CStudio/);
  await expect(page.locator('#app-brand-label')).toHaveText('KRYTH CStudio');
  expect(await page.locator('#app-logo').evaluate(image => image.complete && image.naturalWidth > 0)).toBe(true);
  expect(await page.locator('html').evaluate(element => getComputedStyle(element).fontSize)).toBe('17px');
  expect(await page.locator('#code-input').evaluate(element => getComputedStyle(element).fontSize)).toBe('15px');
  expect(await page.locator('#status-bar').evaluate(element => getComputedStyle(element).fontSize)).toBe('12px');
  await expect(page.locator('#code-input')).toHaveValue('');
  await expect(page.locator('#code-input')).toBeDisabled();
  await expect(page.locator('#file-list')).toContainText('No files yet');
  await expect(page.locator('[data-example]')).toHaveCount(0);
  await page.locator('#run-btn').click();
  await expect(page.locator('#toast')).toContainText('Create a .c file');
  expect(await page.locator('link[rel="stylesheet"]').evaluate(link => Boolean(link.sheet))).toBe(true);
  expect(await page.evaluate(() => window.CSTUDIO_SUPABASE_CONFIG?.url)).toBe('https://szxkhjnlqzselpzxtgff.supabase.co');
  expect(pageErrors).toEqual([]);
});

test('runs a user-created C file using the local fallback', async ({ page }) => {
  await createHelloProgram(page);
  await page.locator('#compiler-select').selectOption('local');
  const resizer = await page.locator('#panel-resizer').boundingBox();
  const panelHeight = await page.locator('#bottom-panel').evaluate(panel => panel.getBoundingClientRect().height);
  await page.mouse.move(resizer.x + resizer.width / 2, resizer.y + resizer.height / 2);
  await page.mouse.down();
  await page.mouse.move(resizer.x + resizer.width / 2, resizer.y - 40, { steps: 3 });
  await page.mouse.up();
  const resizedPanelHeight = await page.locator('#bottom-panel').evaluate(panel => panel.getBoundingClientRect().height);
  expect(resizedPanelHeight).toBeGreaterThan(panelHeight);
  await page.locator('#run-btn').click();

  await expect(page.locator('#panel-output')).toContainText('Hello, World from KRYTH CStudio!');
  await expect(page.locator('#exit-badge')).toContainText('Exit 0');
});

test('migrates untouched starter files out of older saved workspaces', async ({ page }) => {
  const legacyMain = `#include <stdio.h>

int main(void) {
    int num = 0;
    int sum = 0;

    printf("=== Interactive Sum Loop (enter 0 to stop) ===\\n");
    while (1) {
        printf("Enter a number: ");
        fflush(stdout);
        if (scanf("%d", &num) != 1 || num == 0) {
            break;
        }
        sum += num;
        printf("Running sum = %d\\n", sum);
    }

    printf("Final sum = %d\\n", sum);
    return 0;
}
`;
  const userSource = 'int main(void) { return 0; }\n';
  const legacyWorkspace = {
    files: {
      'main.c': legacyMain,
      'node.h': '#ifndef NODE_H\n#define NODE_H\n\ntypedef struct {\n    int id;\n    double score;\n    char label[16];\n} Node;\n\n#endif\n',
      'data.txt': 'CStudio virtual file\nLine 2: fopen() works on Wandbox!\nLine 3: Edit me in the Explorer.\n',
      'yo.c': userSource,
    },
    activeFile: 'main.c',
  };
  await page.addInitScript(workspace => localStorage.setItem('cstudio.workspace.v1', JSON.stringify(workspace)), legacyWorkspace);
  await page.reload();

  await expect(page.locator('#file-list')).toContainText('yo.c');
  await expect(page.locator('#file-list')).not.toContainText('main.c');
  await expect(page.locator('#file-list')).not.toContainText('node.h');
  await expect(page.locator('#file-list')).not.toContainText('data.txt');
  await expect(page.locator('#code-input')).toHaveValue(userSource);
});

test('requires informed consent before sending a workspace to the compile proxy', async ({ page }) => {
  let requestCount = 0;
  let payload;
  let requestHeaders;
  await page.route('https://szxkhjnlqzselpzxtgff.supabase.co/functions/v1/compile', async route => {
    requestCount += 1;
    payload = route.request().postDataJSON();
    requestHeaders = route.request().headers();
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ program_output: 'Remote fixture passed', program_error: '', compiler_error: '', status: 0 }),
    });
  });
  await createHelloProgram(page);
  await page.locator('#run-btn').click();
  await expect(page.locator('#remote-consent-dialog')).toBeVisible();
  await page.locator('#remote-consent-cancel').click();
  expect(requestCount).toBe(0);

  await page.locator('#run-btn').click();
  await page.locator('#remote-consent-continue').click();
  await expect(page.locator('#panel-output')).toContainText('Remote fixture passed');
  expect(payload.compiler).toBe('gcc-head-c');
  expect(payload.code).toContain('Hello, World from KRYTH CStudio!');
  expect(payload.codes).toEqual([]);
  expect(requestHeaders.apikey).toBe(await page.evaluate(() => window.CSTUDIO_SUPABASE_CONFIG.publishableKey));
});

test('runs the selected C file as the entry point through the compile proxy', async ({ page }) => {
  let payload;
  await page.route('https://szxkhjnlqzselpzxtgff.supabase.co/functions/v1/compile', async route => {
    payload = route.request().postDataJSON();
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ program_output: 'Hello from test.c\n', program_error: '', compiler_error: '', status: 0 }),
    });
  });

  await createWorkspaceFile(page, 'test.c');
  const source = '#include <stdio.h>\nint main(void) { puts("Hello from test.c"); return 0; }\n';
  await page.locator('#code-input').fill(source);
  await createWorkspaceFile(page, 'other.c');
  await page.locator('#code-input').fill('int main(void) { return 1; }\n');
  await createWorkspaceFile(page, 'helper.h');
  await page.locator('#code-input').fill('#define HELPER_VALUE 42\n');
  await page.locator('#file-list [data-file="test.c"]').click();
  await page.locator('#run-btn').click();
  await expect(page.locator('#remote-consent-dialog')).toBeVisible();
  await page.locator('#remote-consent-continue').click();

  await expect(page.locator('#panel-output')).toContainText('Hello from test.c');
  expect(payload.code).toBe(source);
  expect(payload.codes.map(file => file.file)).toEqual(['helper.h']);
});

test('runs the selected C file in the local fallback', async ({ page }) => {
  await createWorkspaceFile(page, 'test.c');
  await page.locator('#code-input').fill('#include <stdio.h>\nint main(void) { printf("Hello from test.c\\n"); return 0; }\n');
  await page.locator('#compiler-select').selectOption('local');
  await page.locator('#run-btn').click();

  await expect(page.locator('#panel-output')).toContainText('Hello from test.c');
  await expect(page.locator('#exit-badge')).toContainText('Exit 0');
});

test('pauses at sequential scanf calls and resumes without treating zero as end-of-input', async ({ page }) => {
  await createWorkspaceFile(page, 'interactive.c');
  await page.locator('#code-input').fill([
    '#include <stdio.h>',
    'int main(void) {',
    '    int first = 0;',
    '    int second = 0;',
    '    printf("First value: ");',
    '    if (scanf("%d", &first) != 1) return 1;',
    '    printf("Second value: ");',
    '    if (scanf("%d", &second) != 1) return 1;',
    '    printf("Total: %d\\n", first + second);',
    '    return 0;',
    '}',
  ].join('\n'));
  await page.locator('#compiler-select').selectOption('local');
  await page.locator('#interactive-toggle').check();
  await page.locator('#run-btn').click();

  await expect(page.locator('#interactive-prompt')).toBeVisible();
  await expect(page.locator('#panel-output')).toContainText('First value: ');
  await page.locator('#interactive-input').fill('0');
  await page.locator('#interactive-input').press('Enter');
  await expect(page.locator('#interactive-prompt')).toBeVisible();
  await expect(page.locator('#panel-output')).toContainText('Second value: ');
  await expect(page.locator('#panel-output')).toContainText('First value: 0');

  await page.locator('#interactive-input').fill('5');
  await page.locator('#interactive-input').press('Enter');
  await expect(page.locator('#interactive-prompt')).toBeHidden();
  await expect(page.locator('#panel-output')).toContainText('Total: 5');
  await expect(page.locator('#exit-badge')).toContainText('Exit 0');
});

test('explains that remote scanf input must be supplied as batch stdin', async ({ page }) => {
  let requestCount = 0;
  await page.route('https://szxkhjnlqzselpzxtgff.supabase.co/functions/v1/compile', async route => {
    requestCount += 1;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ program_output: '', program_error: '', compiler_error: '', status: 0 }),
    });
  });
  await createWorkspaceFile(page, 'remote-input.c');
  await page.locator('#code-input').fill('#include <stdio.h>\nint main(void) { int value; scanf("%d", &value); printf("%d\\n", value); }\n');
  await page.locator('#run-btn').click();
  await page.locator('#remote-consent-continue').click();

  await expect(page.locator('#panel-output')).toContainText('Remote GCC/Clang cannot pause for terminal input');
  await expect(page.locator('#interactive-prompt')).toBeHidden();
  expect(requestCount).toBe(1);
});

test('identifies Wandbox container startup failures as infrastructure errors', async ({ page }) => {
  await page.route('https://szxkhjnlqzselpzxtgff.supabase.co/functions/v1/compile', async route => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        program_output: '',
        program_error: 'Error: OCI runtime error: crun: clone: Resource temporarily unavailable',
        compiler_error: '',
        status: 126,
      }),
    });
  });
  await createHelloProgram(page);
  await page.locator('#run-btn').click();
  await page.locator('#remote-consent-continue').click();

  await expect(page.locator('#panel-output')).toContainText('Compiler Container Unavailable (Wandbox)');
  await expect(page.locator('#panel-output')).not.toContainText('UndefinedBehaviorSanitizer');
});

test('still identifies source-located UBSan diagnostics', async ({ page }) => {
  await page.route('https://szxkhjnlqzselpzxtgff.supabase.co/functions/v1/compile', async route => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        program_output: '',
        program_error: '',
        compiler_error: 'prog.c:3:5: runtime error: signed integer overflow',
        status: 1,
      }),
    });
  });
  await createHelloProgram(page);
  await page.locator('#run-btn').click();
  await page.locator('#remote-consent-continue').click();

  await expect(page.locator('#panel-output')).toContainText('UndefinedBehaviorSanitizer (UBSan) Warning/Error');
});

test('identifies external compiler timeouts separately from C errors', async ({ page }) => {
  await page.route('https://szxkhjnlqzselpzxtgff.supabase.co/functions/v1/compile', async route => {
    await route.fulfill({
      status: 504,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'The external compiler service timed out.' }),
    });
  });
  await createHelloProgram(page);
  await page.locator('#run-btn').click();
  await page.locator('#remote-consent-continue').click();

  await expect(page.locator('#panel-output')).toContainText('External Compiler Timed Out (Wandbox)');
  await expect(page.locator('#panel-output')).not.toContainText('UndefinedBehaviorSanitizer');
});

test('shows proxy rate-limit responses without pretending the remote compile succeeded', async ({ page }) => {
  let requestCount = 0;
  await page.route('https://szxkhjnlqzselpzxtgff.supabase.co/functions/v1/compile', async route => {
    requestCount += 1;
    await route.fulfill({
      status: 429,
      headers: { 'Retry-After': '60', 'Access-Control-Expose-Headers': 'Retry-After' },
      contentType: 'application/json',
      body: JSON.stringify({ error: 'Compile request limit reached. Try again shortly.' }),
    });
  });
  await createHelloProgram(page);
  await page.locator('#run-btn').click();
  await page.locator('#remote-consent-continue').click();
  await expect(page.locator('#panel-output')).toContainText('Rate limit reached');
  await expect(page.locator('#panel-output')).toContainText('Try again in 60 seconds');
  await expect(page.locator('#panel-output')).not.toContainText('Fallback (JS)');
  expect(requestCount).toBe(1);
});

test('restores edited files and settings after reload', async ({ page }) => {
  const source = '#include <stdio.h>\nint main(void) { return 7; }';
  await createWorkspaceFile(page, 'workspace.c');
  await page.locator('#code-input').fill(source);
  await page.locator('[data-panel="stdin"]').click();
  await page.locator('#stdin-input').fill('test input');
  await page.locator('#compiler-select').selectOption('local');
  await expect.poll(() => page.evaluate(() => localStorage.getItem('cstudio.workspace.v1'))).toContain('test input');

  await page.reload();
  await expect(page.locator('#code-input')).toHaveValue(source);
  await expect(page.locator('#stdin-input')).toHaveValue('test input');
  await expect(page.locator('#compiler-select')).toHaveValue('local');
});

test('supports phone-width editing, explorer navigation, and running a file', async ({ page }) => {
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.reload();
    await expect(page.locator('#sidebar')).toBeHidden();
    const layout = await page.evaluate(() => ({
      document: document.documentElement.scrollWidth,
      viewport: window.innerWidth,
      editor: document.querySelector('#editor-container').getBoundingClientRect().width,
      toolbar: document.querySelector('#app-toolbar').getBoundingClientRect().height,
      runButton: document.querySelector('#run-btn').getBoundingClientRect().height,
      explorerButton: document.querySelector('#toggle-sidebar-btn').getBoundingClientRect().height,
    }));
    expect(layout.document).toBe(layout.viewport);
    expect(layout.editor).toBeGreaterThan(width - 10);
    expect(layout.toolbar).toBeLessThan(220);
    expect(layout.runButton).toBeGreaterThanOrEqual(40);
    expect(layout.explorerButton).toBeGreaterThanOrEqual(40);

    await page.getByRole('button', { name: 'Toggle Explorer' }).click();
    await expect(page.locator('#sidebar')).toBeVisible();
    await expect(page.locator('#sidebar-backdrop')).toBeVisible();
    await page.locator('#sidebar-backdrop').click({ position: { x: width - 5, y: 50 } });
    await expect(page.locator('#sidebar')).toBeHidden();
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Toggle Explorer' }).click();
  await createHelloProgram(page, 'phone.c');
  await expect(page.locator('#sidebar')).toBeHidden();
  await page.locator('#compiler-select').selectOption('local');
  await page.locator('#run-btn').click();
  await expect(page.locator('#panel-output')).toContainText('Hello, World from KRYTH CStudio!');
});

test('passes WCAG 2.1 A/AA accessibility checks', async ({ page }) => {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();

  expect(results.violations).toEqual([]);
});

test('completes C identifiers and formats braces outside strings and comments', async ({ page }) => {
  await createWorkspaceFile(page, 'editor.c');
  const editor = page.locator('#code-input');
  await editor.fill('#include <stdio.h>\nint main(void) {\n    pri');
  await expect(page.locator('#ghost-layer')).toContainText('ntf');
  await editor.press('Tab');
  await expect(editor).toHaveValue(/printf/);

  await editor.fill('int calculate_sum(int a, int b);\nint main(void) {\n    calc');
  await expect(page.locator('#ghost-layer')).toContainText('ulate_sum');
  await editor.press('Tab');
  await expect(editor).toHaveValue(/calculate_sum/);

  const unformatted = '#include <stdio.h>\nint main(void){\nchar *s = "}"; // {\nif (1){\nputs(s);\n}\nreturn 0;\n}\n';
  await editor.fill(unformatted);
  await page.locator('#format-btn').click();
  await expect(editor).toHaveValue(
    '#include <stdio.h>\nint main(void){\n    char *s = "}"; // {\n    if (1){\n        puts(s);\n    }\n    return 0;\n}\n',
  );
});

test('loads a lesson and marks it complete only when all automated cases pass', async ({ page }) => {
  await page.locator('#compiler-select').selectOption('local');
  await page.locator('#lessons-btn').click();
  await page.locator('#lesson-select').selectOption('add-two-numbers');
  await page.locator('#lesson-load-btn').click();
  await expect(page.locator('#code-input')).toHaveValue(/TODO/);
  await expect(page.locator('#lesson-dialog')).toBeHidden();
  await page.locator('#lessons-btn').click();
  await page.locator('#lesson-check-btn').click();
  await expect(page.locator('#lesson-test-results')).toContainText('FAIL · Positive numbers');
  await expect(page.locator('#lesson-progress')).toContainText('Some tests failed');
  await page.locator('#lesson-close-btn').click();

  await page.locator('#code-input').fill([
    '#include <stdio.h>',
    'int main(void) {',
    '    int a = 0;',
    '    int b = 0;',
    '    scanf("%d %d", &a, &b);',
    '    printf("%d\\n", a + b);',
    '    return 0;',
    '}',
  ].join('\n'));
  await page.locator('#lessons-btn').click();
  await page.locator('#lesson-check-btn').click();
  await expect(page.locator('#lesson-test-results')).toContainText('PASS · Positive numbers');
  await expect(page.locator('#lesson-test-results')).toContainText('PASS · Mixed signs');
  await expect(page.locator('#lesson-progress')).toContainText('All tests passed');

  await page.reload();
  await page.locator('#lessons-btn').click();
  await page.locator('#lesson-select').selectOption('add-two-numbers');
  await expect(page.locator('#lesson-progress')).toContainText('Completed in this workspace');
});

test('requires remote compiler consent before a lesson sends its test cases', async ({ page }) => {
  let requestCount = 0;
  await page.route('https://szxkhjnlqzselpzxtgff.supabase.co/functions/v1/compile', async route => {
    requestCount += 1;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ program_output: '5\n', program_error: '', compiler_error: '', status: 0 }),
    });
  });
  await page.locator('#lessons-btn').click();
  await page.locator('#lesson-select').selectOption('add-two-numbers');
  await page.locator('#lesson-load-btn').click();
  await page.locator('#code-input').fill('#include <stdio.h>\nint main(void) { return 0; }\n');
  await page.locator('#lessons-btn').click();
  await page.locator('#lesson-check-btn').click();
  await expect(page.locator('#remote-consent-dialog')).toBeVisible();
  expect(requestCount).toBe(0);

  await page.locator('#remote-consent-continue').click();
  await expect(page.locator('#lesson-progress')).toContainText('All tests passed');
  expect(requestCount).toBe(2);
});

test('exports and imports a validated multi-file workspace JSON file', async ({ page }) => {
  const projectSource = '#include <stdio.h>\nint main(void) { return 0; }\n';
  await createWorkspaceFile(page, 'project.c');
  await page.locator('#code-input').fill(projectSource);
  await page.locator('#new-file-btn').click();
  await page.locator('#new-file-input').fill('helper.h');
  await page.locator('#new-file-input').press('Enter');
  const helperSource = 'int answer(void) { return 42; }\n';
  await page.locator('#code-input').fill(helperSource);

  const downloadPromise = page.waitForEvent('download');
  await page.locator('#export-workspace-btn').click();
  const download = await downloadPromise;
  const exported = JSON.parse(await fs.readFile(await download.path(), 'utf8'));
  expect(exported.format).toBe('cstudio-workspace');
  expect(exported.version).toBe(1);
  expect(exported.workspace.files).toMatchObject({ 'project.c': projectSource, 'helper.h': helperSource });

  await page.locator('#code-input').fill('changed');
  await page.locator('#workspace-file-input').setInputFiles({
    name: 'workspace.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(exported)),
  });
  await expect(page.locator('#code-input')).toHaveValue(helperSource);
  await expect(page.locator('#file-list')).toContainText('project.c');
  await expect(page.locator('#file-list')).toContainText('helper.h');

  await page.locator('#workspace-file-input').setInputFiles({
    name: 'invalid.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ format: 'cstudio-workspace', version: 1, workspace: { files: { '../bad.c': 'bad' } } })),
  });
  await expect(page.locator('#toast')).toContainText('Import failed');
});

test('creates a share link and requires confirmation before replacing a workspace', async ({ page }) => {
  const sharedSource = '#include <stdio.h>\nint main(void) { puts("shared"); return 0; }\n';
  await createWorkspaceFile(page, 'share.c');
  await page.locator('#code-input').fill(sharedSource);
  await page.locator('#share-workspace-btn').click();
  await expect(page.locator('#share-dialog')).toBeVisible();
  const link = await page.locator('#share-url-input').inputValue();
  expect(link).toMatch(/#workspace=[A-Za-z0-9_-]+$/);

  await page.locator('#share-close-btn').click();
  await page.locator('#code-input').fill('int main(void) { return 1; }');
  await expect.poll(() => page.evaluate(() => localStorage.getItem('cstudio.workspace.v1'))).toContain('return 1');
  const sharedPage = await page.context().newPage();
  await sharedPage.goto(link);
  await expect(sharedPage.locator('#shared-workspace-dialog')).toBeVisible();
  await expect(sharedPage.locator('#code-input')).not.toHaveValue(sharedSource);
  await sharedPage.locator('#shared-workspace-load-btn').click();
  await expect(sharedPage.locator('#code-input')).toHaveValue(sharedSource);
  await expect(sharedPage).toHaveURL(/\/$/);
});
