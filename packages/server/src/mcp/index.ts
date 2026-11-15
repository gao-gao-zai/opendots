// SPDX-License-Identifier: GPL-3.0-or-later
// 汇报用的本机 MCP 服务（m1-spec 4.7）。
export {
  McpReportServer,
  MCP_SERVER_NAME,
  SUBMIT_REPORT_TOOL,
  SUBMIT_REPORT_DESCRIPTION,
  submitReportInput,
  type McpReportServerDeps,
} from "./report-server.ts";
export { REPORT_TEXT_LIMIT, renderReportText, reportTextLength, truncateReport } from "./report-text.ts";
