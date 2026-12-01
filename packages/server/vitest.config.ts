// SPDX-License-Identifier: GPL-3.0-or-later
// 在本包目录里直接跑 vitest 时也要和根配置一样把 HOME 换成临时目录（见 testkit/src/vitest-package-config.ts）。
import { packageVitestConfig } from "../testkit/src/vitest-package-config.ts";

export default packageVitestConfig();
