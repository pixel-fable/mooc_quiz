/**
 * apps/hmi/index.mjs —— HMI 入口别名
 *
 * 现有实现在 tools/hmi-server.mjs（保留该路径以兼容既有测试/脚本）。
 * 需要按《软 PLC 控制架构设计 v1》§2.3 的 apps/hmi 路径引用时，从这里取，
 * 不复制第二份 HMI 实现。
 */
export {
  createHmiServer,
  DEFAULT_PORT,
  HOST,
  DEFAULT_RUNS_DIR,
  COMMAND_TOKEN_HEADER
} from '../../tools/hmi-server.mjs';
