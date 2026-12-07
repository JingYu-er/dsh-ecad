/**
 * 块名 → 英文模块名（S293）。
 *
 * 拆成独立一层的原因：英文模块名有两个消费者——子页图框标题（emit.ts）与子页文件名
 * （page-files.ts）。emit.ts 已经 import 了 pages.ts，pages.ts 不能再反向 import emit.ts，
 * 把词表放在这里，两边都只依赖这一层，不产生环。
 */
const ASCII_ONLY = /^[\x20-\x7e]+$/u;
/**
 * 块名 → 图框标题上的英文模块名。
 *
 * 参照件的模块页每页两条文字：一条英文模块名当标题、一条中文功能说明。词表只收常见块名，
 * 认不出的按关键词兜底，最后才落到 MODULE——宁可能看懂，也不把中文塞进英文标题。
 */
const BLOCK_ENGLISH_NAME = {
    主控与外设: "MCU & PERIPHERALS",
    无源与去耦: "PASSIVES & DECOUPLING",
    时钟: "CLOCK",
    接口与连接: "INTERFACES & CONNECTORS",
    按键: "PUSH BUTTONS",
    指示与保护: "INDICATORS & PROTECTION",
    开关: "SWITCHES",
    未分块: "UNASSIGNED",
    主控: "MCU",
    无源: "PASSIVES",
    电源: "POWER SUPPLY",
    供电: "POWER SUPPLY",
    接口: "INTERFACES",
    灯: "LED INDICATORS",
    显示: "DISPLAY",
    传感: "SENSORS",
    存储: "STORAGE",
    调试: "DEBUG",
    输入: "INPUT",
    音频: "AUDIO",
    蜂鸣器: "BUZZER",
    串口: "UART",
    通信: "COMMUNICATION",
    无线: "WIRELESS",
    电机: "MOTOR",
    驱动: "DRIVER",
    充电: "CHARGING",
    电池: "BATTERY",
    复位: "RESET",
    启动: "BOOT",
    扩展: "EXPANSION",
};
/** 块名里出现这些词就按它认模块；顺序即优先级。 */
const BLOCK_ENGLISH_KEYWORD = [
    ["主控", "MCU"],
    ["单片机", "MCU"],
    ["电源", "POWER SUPPLY"],
    ["供电", "POWER SUPPLY"],
    ["去耦", "DECOUPLING"],
    ["无源", "PASSIVES"],
    ["接口", "INTERFACES"],
    ["连接", "CONNECTORS"],
    ["按键", "PUSH BUTTONS"],
    ["键盘", "KEYPAD"],
    ["时钟", "CLOCK"],
    ["晶振", "CLOCK"],
    ["指示", "INDICATORS"],
    ["灯", "LED INDICATORS"],
    ["显示", "DISPLAY"],
    ["传感", "SENSORS"],
    ["存储", "STORAGE"],
    ["调试", "DEBUG"],
    ["保护", "PROTECTION"],
    ["开关", "SWITCHES"],
];
/** 图框标题上的英文模块名：块名本身是 ASCII 就直接大写使用。 */
export function englishBlockName(name) {
    const text = name.trim();
    if (text === "")
        return "MODULE";
    const direct = BLOCK_ENGLISH_NAME[text];
    if (direct !== undefined)
        return direct;
    if (ASCII_ONLY.test(text))
        return text.toUpperCase();
    for (const [needle, english] of BLOCK_ENGLISH_KEYWORD) {
        if (text.includes(needle))
            return english;
    }
    return "MODULE";
}
/** 压成文件名片段：英文模块名 → 大写、非字母数字压成单个下划线。 */
export function englishSlug(name) {
    const slug = englishBlockName(name)
        .toUpperCase()
        .replace(/[^A-Z0-9]+/gu, "_")
        .replace(/_+/gu, "_")
        .replace(/^_+|_+$/gu, "");
    return slug === "" ? "MODULE" : slug;
}
