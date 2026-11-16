// SPDX-License-Identifier: GPL-3.0-or-later
// "@opendots/server/testing"：只给测试用的东西（单元测试和 testkit 的本机 HTTPS 服务器）。生产代码不要从这里导入。
// TEST_CERT、TEST_KEY 是嵌在源码里的自签证书和私钥（EC P-256，CN fetch.test，SAN fetch.test、other.test），
// 平台经 options.info.tlsCa 只在测试里信任它。
export { TEST_CERT, TEST_KEY } from "./tls-fixture.ts";
