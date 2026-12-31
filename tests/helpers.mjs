// 测试基座：临时 dataDir + 假 ctx，不碰真实 ~/.dsh
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function tmpDir(prefix = "mk-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// 假 ctx：捕获 tool / 事件处理器 / 提示词分节
export function makeCtx(services = {}) {
  const tools = [];
  const handlers = new Map();
  const ctx = {
    get(name) { return services[name] ?? null; },
    effect(fn) {
      const d = fn();
      return () => { try { if (typeof d === "function") d(); } catch {} };
    },
    on(event, handler) { handlers.set(event, handler); return () => {}; },
    logger: { warn() {}, info() {}, error() {} },
    tools: { register(tool) { tools.push(tool); return () => {}; } },
  };
  return { ctx, tools, handlers, services };
}

// 每次 import 带不同 query，强制新模块实例，避免模块级 db 句柄跨用例串库
let loadSeq = 0;
export async function loadApply() {
  loadSeq += 1;
  const mod = await import(`../index.js?v=${loadSeq}`);
  return mod.apply;
}

export async function call(tools, args, exec = {}) {
  const tool = tools.find((t) => t.name === "memory_keeper");
  if (!tool) throw new Error("memory_keeper 没注册上");
  return tool.execute(args, exec);
}

// 最小可用服务：Web 路由、水位、提示词分节
export function quietServices() {
  const sections = [];
  // 捕获面板路由，测试可以直接调 handler，不必真起 HTTP 服务
  const routes = [];
  return {
    webServer: { register(def) { routes.push(def); return () => {}; } },
    tokenMeter: { contextPressure() { return { pressureTokens: 100, contextWindow: 1000 }; } },
    systemPrompt: {
      getSectionOrder() { return 3000; },
      section(def) { sections.push(def); return () => {}; },
    },
    __sections: sections,
    __routes: routes,
  };
}
