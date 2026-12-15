/**
 * packages/safety/index.mjs —— 安全联锁包入口
 *
 * 业务代码只从这里 import：ACTIONS / evaluate / createSafetyGate。
 * 依赖方向：Safety → 纯规则；不可反向 import Capability/Controller/Host。
 */
export { ACTIONS, RULE_IDS, evaluate } from './rules.mjs';
export { createSafetyGate } from './gate.mjs';

import { ACTIONS, RULE_IDS, evaluate } from './rules.mjs';
import { createSafetyGate } from './gate.mjs';

export default { ACTIONS, RULE_IDS, evaluate, createSafetyGate };
