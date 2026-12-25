#!/usr/bin/env node
/**
 * 循环依赖检测工具
 * 用法: node scripts/detect-cycles.js [folder]
 */

const fs = require('fs');
const path = require('path');

const folder = process.argv[2] || 'src/main/agent';

// 解析 require 语句
function extractRequires(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  const requires = new Set();

  // 匹配 require('./xxx') 和 require('../xxx')
  const pattern = /require\(['"]([./\\]*[\w/.-]+)['"]\)/g;
  let match;

  while ((match = pattern.exec(content)) !== null) {
    let required = match[1];
    // 相对路径转绝对
    if (required.startsWith('.')) {
      required = path.resolve(path.dirname(filePath), required);
      // 添加 .js 后缀
      if (!required.endsWith('.js')) {
        required += '.js';
      }
    }
    requires.add(required);
  }

  return requires;
}

// 获取所有 JS 文件
function getAllJsFiles(dir) {
  const files = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...getAllJsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      files.push(fullPath);
    }
  }

  return files;
}

// 构建依赖图
const files = getAllJsFiles(folder);
const graph = {};

for (const file of files) {
  const requires = extractRequires(file);
  const normalizedFile = path.normalize(file);
  graph[normalizedFile] = Array.from(requires)
    .filter(req => req.includes(folder))
    .map(req => path.normalize(req));
}

// DFS 循环检测
function findCycles(graph, maxDepth = 5) {
  const cycles = [];

  function dfs(start, current, path, visited, depth) {
    if (depth > maxDepth) return;

    for (const next of graph[current] || []) {
      if (next === start && path.length >= 2) {
        cycles.push([...path, next]);
        return;
      }

      if (!visited.has(next)) {
        visited.add(next);
        dfs(start, next, [...path, next], visited, depth + 1);
        visited.delete(next);
      }
    }
  }

  for (const start of Object.keys(graph)) {
    const visited = new Set([start]);
    dfs(start, start, [start], visited, 0);
  }

  return cycles;
}

// 去重
function deduplicateCycles(cycles) {
  const seen = new Set();
  const unique = [];

  for (const cycle of cycles) {
    // 规范化循环（找到最小元素作为起点）
    const minIdx = cycle.slice(0, -1).reduce((min, curr, i, arr) =>
      arr[i] < arr[min] ? i : min, 0);
    const normalized = [...cycle.slice(minIdx + 1), ...cycle.slice(0, minIdx + 1)];
    const key = normalized.join(' -> ');

    if (!seen.has(key)) {
      seen.add(key);
      unique.push(cycle);
    }
  }

  return unique;
}

// 主逻辑
const cycles = findCycles(graph);
const uniqueCycles = deduplicateCycles(cycles);

console.log('\n' + '='.repeat(70));
console.log('循环依赖检测报告');
console.log('='.repeat(70));

if (uniqueCycles.length === 0) {
  console.log('\n✓ 未发现循环依赖！');
  process.exit(0);
}

console.log(`\n找到 ${uniqueCycles.length} 个循环链：\n`);

uniqueCycles.sort((a, b) => a.length - b.length);

for (let i = 0; i < Math.min(uniqueCycles.length, 20); i++) {
  const cycle = uniqueCycles[i];
  const files = cycle.map(f =>
    path.relative(folder, f).replace(/\.js$/, '')
  );

  console.log(`${i + 1}. ${files.length}-cycle: ${files.join(' -> ')}`);
}

if (uniqueCycles.length > 20) {
  console.log(`\n... 和 ${uniqueCycles.length - 20} 个更多的循环`);
}

// 统计最常见的文件
const fileCycleCount = {};
for (const cycle of uniqueCycles) {
  for (const file of cycle.slice(0, -1)) {
    const baseName = path.basename(file, '.js');
    fileCycleCount[baseName] = (fileCycleCount[baseName] || 0) + 1;
  }
}

console.log('\n最常出现在循环中的文件：\n');
Object.entries(fileCycleCount)
  .sort((a, b) => b[1] - a[1])
  .slice(0, 10)
  .forEach(([file, count], i) => {
    console.log(`${i + 1}. ${file}: ${count} 个循环`);
  });

console.log('\n' + '='.repeat(70));
process.exit(uniqueCycles.length > 0 ? 1 : 0);
