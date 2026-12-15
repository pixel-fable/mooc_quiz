#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const root = __dirname;
const dist = path.join(root, 'dist');
const src = path.join(root, 'src');
const privateDataFile = path.join(root, 'private', 'legacy-exam-1000.js');
const exampleDataFile = path.join(root, 'data', 'example-data.js');
const publicBootstrapFile = path.join(src, '98-public.js');
const privateBootstrapFile = path.join(src, '99-autostart.js');

const coreFiles = [
  '00-core.js',
  '10-humanizer.js',
  '20-question-bank.js',
  '27-answer-providers.js',
  '25-option-resolver.js',
  '30-legacy-exam-adapter.js',
  '32-mooc-runner.js',
  '33-video-drive.js',
  '34-popup-guard.js',
  '35-quiz-lite.js',
  '36-qbank-lookup.js',
  '37-safe-click.js',
  '35-hud.js',
  '38-plugin-policy.js',
  '40-engine.js',
  '50-setup-panel.js'
];

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

function header(title) {
  return [
    '/*!',
    ' * QuizAutomation v2.0.0',
    ' * ' + title,
    ' * Generated: ' + new Date().toISOString(),
    ' * Note: synthetic events keep isTrusted=false. This toolkit improves realism, not trust.',
    ' */',
    ''
  ].join('\n');
}

function buildLibrary() {
  return header('Reusable browser library: engine + providers + plugin policy + setup panel') +
    coreFiles.map(file => read(path.join(src, file))).join('\n');
}

const library = buildLibrary();
const exampleData = read(exampleDataFile);
const publicBootstrap = read(publicBootstrapFile);
const libraryPath = path.join(dist, 'quiz-automation.js');
const publicPath = path.join(dist, 'quiz-automation.public.js');
const privatePath = path.join(dist, 'quiz-automation.bundle.js');

fs.mkdirSync(dist, { recursive: true });
fs.writeFileSync(libraryPath, library + '\n', 'utf8');
fs.writeFileSync(publicPath, header('Public bundle: example data + setup panel') + library + '\n' + exampleData + '\n' + publicBootstrap + '\n', 'utf8');

const outputs = [libraryPath, publicPath];
const publicMeta = {
  version: '2.0.0',
  generatedAt: new Date().toISOString(),
  library: 'dist/quiz-automation.js',
  publicBundle: 'dist/quiz-automation.public.js',
  exampleData: 'data/example-data.js',
  files: coreFiles.concat(['98-public.js'])
};
fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(publicMeta, null, 2) + '\n', 'utf8');

if (fs.existsSync(privateDataFile)) {
  const privateData = read(privateDataFile);
  const privateBootstrap = read(privateBootstrapFile);
  fs.writeFileSync(privatePath, header('PRIVATE bundle: contains private question bank, do not commit') + library + '\n' + privateData + '\n' + privateBootstrap + '\n', 'utf8');
  outputs.push(privatePath);
  fs.writeFileSync(path.join(root, 'manifest.private.json'), JSON.stringify({
    version: '2.0.0',
    generatedAt: new Date().toISOString(),
    privateBundle: 'dist/quiz-automation.bundle.js',
    privateData: 'private/legacy-exam-1000.js',
    files: coreFiles.concat(['99-autostart.js'])
  }, null, 2) + '\n', 'utf8');
} else {
  console.warn('private/legacy-exam-1000.js not found; skipped private bundle');
}

for (const file of outputs) {
  const bytes = fs.statSync(file).size;
  console.log(path.relative(root, file) + '  ' + bytes + ' bytes');
}
