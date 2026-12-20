const fs = require('node:fs');
const path = require('node:path');

const root = __dirname;
const output = path.join(root, 'dist');
const htmlFile = 'cstudio_guardrails_timeout_sanitizer_signal_decoder.html';

fs.mkdirSync(output, { recursive: true });
fs.copyFileSync(path.join(root, htmlFile), path.join(output, 'index.html'));
fs.copyFileSync(path.join(root, 'styles.css'), path.join(output, 'styles.css'));
fs.copyFileSync(path.join(root, 'supabase-config.js'), path.join(output, 'supabase-config.js'));
fs.copyFileSync(path.join(root, 'kryth-mark.svg'), path.join(output, 'kryth-mark.svg'));
console.log('Static site built in dist/.');
