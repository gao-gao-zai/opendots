// SPDX-License-Identifier: GPL-3.0-or-later
// 托盘这一边的控制通道协议（m6-spec 4.5、4.8、5.3；权威定义是 packages/contracts/src/control.ts）。
// 每行一条 JSON，不带 BOM 的 UTF-8，每行不超过 64 KB（UTF-8 字节数，不含换行），每条带 t，字段和 t 平铺在同一层。
// 解码照 contracts 的 decodeServiceLine：行首的 U+FEFF、行尾的 \r 去掉；太长、不是 JSON、没有 t、字段不对的是坏行；
// 不认识的类型照规矩忽略。多出来的字段不管（zod 的 object 默认也是丢掉不认识的键）。
// 只用 C# 5 语法，只引用 mscorlib，能在 mono 上测。
using System;
using System.Collections.Generic;
using System.Text;
using System.Text.RegularExpressions;

public enum DecodeKind { Message, Unknown, Invalid }

/// <summary>服务发来的一条消息。按 T 只有对应的字段有值。</summary>
public sealed class ServiceMsg {
  public string T;
  // hello
  public int V;
  public string Version;
  public int Pid;
  public string Node;
  // state
  public ControlState State;
  // open.url、pairing
  public string Url;
  // pair.confirm、pair.cancel
  public string RequestId;
  public string Code;     // pair.confirm 的 6 位数字；fatal 的 code
  public string Reason;   // pair.cancel、bye
  // notify
  public string Id;       // notify、autostart.query、autostart.apply
  public string Title;
  public string Body;
  // autostart.apply
  public string Action;
  // autostart.status（D2）
  public string Status;
  // ack
  public string Of;
  public bool Ok;
  public string Message;  // ack（可能为 null）、fatal
}

/// <summary>state 的内容（m6-spec 4.8）。</summary>
public sealed class ControlState {
  public string Phase;
  public bool Paused;           // paused 不为 null
  public string PausedSince;
  public string PausedBy;
  public string Url;            // 可能为 null
  public int Pending;
  public int RunningAgents;
  public string DataDir;        // 可能为 null
  public string Version;
}

public sealed class Decoded {
  public DecodeKind Kind;
  public ServiceMsg Message;    // Kind == Message
  public string Type;           // Message、Unknown 时是 t
  public string Reason;         // Invalid：too_long、not_json、no_type、bad_fields
  public string Detail;
}

public static class Protocol {
  /// <summary>协议版本（hello 的 v），和 contracts 的 CONTROL_PROTOCOL_VERSION 一致。</summary>
  public const int Version = 1;
  /// <summary>每行的上限（UTF-8 字节数，不含换行），和 contracts 的 CONTROL_MAX_LINE_BYTES 一致。</summary>
  public const int MaxLineBytes = 64 * 1024;

  static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, false);

  internal static readonly HashSet<string> ServiceTypes = new HashSet<string>(StringComparer.Ordinal) {
    "hello", "state", "open.url", "pairing", "pair.confirm", "pair.cancel", "notify",
    "autostart.query", "autostart.apply", "autostart.status", "ack", "fatal", "bye",
  };

  public static readonly string[] Phases = { "starting", "confirm_move", "locked", "open", "moving", "stopping" };
  internal static readonly string[] AutostartActions = { "enable", "disable", "reenable", "repoint" };
  /// <summary>autostart.status 的六种（第 6.2 节的表），和 contracts 的 AutostartStatus 一致。</summary>
  public static readonly string[] AutostartStatuses = { "on", "off", "disabled_by_you", "other_copy", "moved", "unsupported" };
  internal static readonly string[] AckOf = { "pause", "resume" };
  internal static readonly string[] CancelReasons = { "duplicate", "expired" };
  static readonly Regex SixDigits = new Regex("^[0-9]{6}$", RegexOptions.CultureInvariant);

  // ---------- 解码 ----------

  public static Decoded DecodeServiceLine(string line) {
    string text = line ?? "";
    if (text.Length > 0 && text[0] == '\uFEFF') text = text.Substring(1);
    if (text.Length > 0 && text[text.Length - 1] == '\r') text = text.Substring(0, text.Length - 1);
    if (text.Length > MaxLineBytes || Utf8.GetByteCount(text) > MaxLineBytes) return Invalid("too_long", "一行超过了 " + MaxLineBytes + " 字节");
    object raw;
    try { raw = Json.Parse(text); }
    catch (JsonException e) { return Invalid("not_json", e.Message); }
    Dictionary<string, object> o = raw as Dictionary<string, object>;
    object tv;
    if (o == null || !o.TryGetValue("t", out tv) || !(tv is string)) return Invalid("no_type", "没有字符串的 t");
    string t = (string)tv;
    if (!ServiceTypes.Contains(t)) {
      Decoded u = new Decoded();
      u.Kind = DecodeKind.Unknown;
      u.Type = t;
      return u;
    }
    ServiceMsg m = new ServiceMsg();
    m.T = t;
    string bad = Fill(m, o);
    if (bad != null) return Invalid("bad_fields", t + "：" + bad);
    Decoded d = new Decoded();
    d.Kind = DecodeKind.Message;
    d.Type = t;
    d.Message = m;
    return d;
  }

  static Decoded Invalid(string reason, string detail) {
    Decoded d = new Decoded();
    d.Kind = DecodeKind.Invalid;
    d.Reason = reason;
    d.Detail = detail;
    return d;
  }

  // 按类型检查并取出字段；不对时返回原因。
  static string Fill(ServiceMsg m, Dictionary<string, object> o) {
    string err = null;
    switch (m.T) {
      case "hello":
        // 先只看 v：别的版本的服务可能改了 hello 的其余字段，严格校验的话托盘认不出"版本不一致"，一直停在"正在启动"。
        // v 是整数但不等于 Version：其余字段能取就取（取不到是 null、0），照常解出来，交给 TrayCore 走版本不一致。
        m.V = Int(o, "v", false, ref err);
        if (err != null) break;
        if (m.V != Version) {
          string loose = null;
          m.Version = Str(o, "version", true, ref loose);
          loose = null;
          m.Pid = Int(o, "pid", false, ref loose);
          loose = null;
          m.Node = Str(o, "node", true, ref loose);
          break;
        }
        m.Version = Str(o, "version", false, ref err);
        m.Pid = Int(o, "pid", false, ref err);
        m.Node = Str(o, "node", false, ref err);
        break;
      case "state": {
        ControlState s = new ControlState();
        s.Phase = Enum(o, "phase", Phases, ref err);
        object p;
        if (!o.TryGetValue("paused", out p)) err = err ?? "缺 paused";
        else if (p != null) {
          Dictionary<string, object> po = p as Dictionary<string, object>;
          if (po == null) err = err ?? "paused 不是对象";
          else {
            s.Paused = true;
            s.PausedSince = Str(po, "since", false, ref err);
            s.PausedBy = Str(po, "by", false, ref err);
          }
        }
        s.Url = Str(o, "url", true, ref err);
        s.Pending = Count(o, "pending", ref err);
        s.RunningAgents = Count(o, "runningAgents", ref err);
        s.DataDir = Str(o, "dataDir", true, ref err);
        s.Version = Str(o, "version", false, ref err);
        m.State = s;
        break;
      }
      case "open.url":
      case "pairing":
        m.Url = Str(o, "url", false, ref err);
        break;
      case "pair.confirm":
        m.RequestId = Str(o, "requestId", false, ref err);
        m.Code = Str(o, "code", false, ref err);
        if (m.Code != null && !SixDigits.IsMatch(m.Code)) err = err ?? "code 不是 6 位数字";
        break;
      case "pair.cancel":
        m.RequestId = Str(o, "requestId", false, ref err);
        m.Reason = Enum(o, "reason", CancelReasons, ref err);
        break;
      case "notify":
        m.Id = Str(o, "id", false, ref err);
        m.Title = Str(o, "title", false, ref err);
        m.Body = Str(o, "body", true, ref err);
        break;
      case "autostart.query":
        m.Id = Str(o, "id", false, ref err);
        break;
      case "autostart.apply":
        m.Id = Str(o, "id", false, ref err);
        m.Action = Enum(o, "action", AutostartActions, ref err);
        break;
      case "autostart.status":
        // 照契约严格查：不认识的状态是坏行（忽略，菜单照上一条显示）
        m.Status = Enum(o, "status", AutostartStatuses, ref err);
        break;
      case "ack":
        m.Of = Enum(o, "of", AckOf, ref err);
        m.Ok = Bool(o, "ok", ref err);
        m.Message = Str(o, "message", true, ref err);
        break;
      case "fatal":
        // code 不按枚举严格查：服务以后加了新的 code，托盘照样当成启动失败、不重启（第 5.2 节），只是没有专门的文字。
        m.Code = Str(o, "code", false, ref err);
        m.Message = Str(o, "message", false, ref err);
        break;
      case "bye":
        // reason 同样不严格查：收到 bye 就够了。
        m.Reason = Str(o, "reason", false, ref err);
        break;
    }
    return err;
  }

  static string Str(Dictionary<string, object> o, string key, bool nullable, ref string err) {
    object v;
    if (!o.TryGetValue(key, out v)) { if (err == null) err = "缺 " + key; return null; }
    if (v == null) { if (!nullable && err == null) err = key + " 不能为 null"; return null; }
    string s = v as string;
    if (s == null && err == null) err = key + " 不是字符串";
    return s;
  }

  static int Int(Dictionary<string, object> o, string key, bool nonNegative, ref string err) {
    object v;
    if (!o.TryGetValue(key, out v)) { if (err == null) err = "缺 " + key; return 0; }
    if (!(v is double)) { if (err == null) err = key + " 不是数字"; return 0; }
    double d = (double)v;
    if (d != Math.Floor(d) || d > int.MaxValue || d < int.MinValue) { if (err == null) err = key + " 不是整数"; return 0; }
    if (nonNegative && d < 0) { if (err == null) err = key + " 是负数"; return 0; }
    return (int)d;
  }

  static int Count(Dictionary<string, object> o, string key, ref string err) { return Int(o, key, true, ref err); }

  static bool Bool(Dictionary<string, object> o, string key, ref string err) {
    object v;
    if (!o.TryGetValue(key, out v)) { if (err == null) err = "缺 " + key; return false; }
    if (!(v is bool)) { if (err == null) err = key + " 不是 true/false"; return false; }
    return (bool)v;
  }

  static string Enum(Dictionary<string, object> o, string key, string[] allowed, ref string err) {
    string s = Str(o, key, false, ref err);
    if (s == null) return null;
    if (Array.IndexOf(allowed, s) < 0) { if (err == null) err = key + " 的值不认识：" + s; return null; }
    return s;
  }

  // ---------- 编码（托盘 → 服务） ----------

  public static string Hello(string trayVersion, string exePath, string launchedBy) {
    return Hello(trayVersion, exePath, launchedBy, null);
  }

  /// <summary>firstRunAutostart 有值时带上 firstRun {autostart}（安装程序的 first-run.json，第 6.4、7.3 节；D2 按集成者的决定补的可选字段）。</summary>
  public static string Hello(string trayVersion, string exePath, string launchedBy, bool? firstRunAutostart) {
    Json.Obj o = new Json.Obj().Add("t", "hello").Add("v", Version).Add("trayVersion", trayVersion)
      .Add("exePath", exePath).Add("launchedBy", launchedBy);
    if (firstRunAutostart.HasValue) o.Add("firstRun", new Json.Obj().Add("autostart", firstRunAutostart.Value));
    return Json.Stringify(o);
  }

  public static string Open(string notifyId) {
    Json.Obj o = new Json.Obj().Add("t", "open");
    if (notifyId != null) o.Add("notifyId", notifyId);
    return Json.Stringify(o);
  }

  public static string Pairing() { return Json.Stringify(new Json.Obj().Add("t", "pairing")); }

  public static string PairAnswer(string requestId, bool ok) {
    return Json.Stringify(new Json.Obj().Add("t", "pair.answer").Add("requestId", requestId).Add("ok", ok));
  }

  public static string Pause() { return Json.Stringify(new Json.Obj().Add("t", "pause")); }
  public static string Resume() { return Json.Stringify(new Json.Obj().Add("t", "resume")); }

  public static string Shutdown(string reason) {
    return Json.Stringify(new Json.Obj().Add("t", "shutdown").Add("reason", reason));
  }

  // autostart.facts、autostart.done：回 autostart.query、autostart.apply（第 6.2 节）
  public static string AutostartFacts(string id, string runValue, string approved, string selfCommand, bool targetExists) {
    return Json.Stringify(new Json.Obj().Add("t", "autostart.facts").Add("id", id).Add("runValue", runValue)
      .Add("approved", approved).Add("selfCommand", selfCommand).Add("targetExists", targetExists));
  }

  public static string AutostartDone(string id, bool ok, string error) {
    return Json.Stringify(new Json.Obj().Add("t", "autostart.done").Add("id", id).Add("ok", ok).Add("error", error));
  }

  /// <summary>你在托盘菜单里勾上（on）或取消了"登录时启动"：on 是想要的结果，不是"切换"（D2 按集成者的决定补的）。</summary>
  public static string AutostartSet(bool on) {
    return Json.Stringify(new Json.Obj().Add("t", "autostart.set").Add("on", on));
  }

  /// <summary>编好的一行是否在上限之内（UTF-8 字节数）。超了的不发（写出端会丢掉并记日志）。</summary>
  public static bool FitsLine(string line) {
    return line.Length <= MaxLineBytes && Utf8.GetByteCount(line) <= MaxLineBytes;
  }
}
