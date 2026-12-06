/**
 * tscircuit 旧运行时（S136–S290）：S290 随 tscircuit 一起退休。
 *
 * 建板改走「原理图导网表 + KiCad」之后，插件不再需要 hardware/circuit/node_modules，
 * 也不再检测、联接或统计那个约 730 MB 的依赖。保留这一个常量是给面板用的固定结论：
 * 前端还会问「运行时好了没」，答案现在是「不需要了」。
 */
export const ECAD_RUNTIME_RETIRED = "tscircuit 运行时已移除（S290）：建板改走原理图导网表，不再需要它。";
