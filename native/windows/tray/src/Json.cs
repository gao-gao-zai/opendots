// SPDX-License-Identifier: GPL-3.0-or-later
// 控制通道用的小 JSON 编解码（m6-spec 5.3）。.NET Framework 4.8 没有 System.Text.Json，托盘要零依赖，所以自己写。
// 只用 C# 5 语法，只引用 mscorlib，能在 mono 上测。
// 解码：严格按 RFC 8259（字符串里不许有未转义的控制字符、数字照 JSON 的语法、值后面不许有别的东西），
//   对象 → Dictionary<string, object>（同名键后者覆盖，和 JSON.parse 一样），数组 → List<object>，
//   字符串 → string，数字 → double，true/false → bool，null → null。嵌套深度有上限，防止栈溢出。
// 编码：键按加入的顺序写；字符串里的 " \ 和控制字符转义，非 ASCII 原样写（由 UTF-8 的写出端编码），
//   落单的代理项写成 \uXXXX（不然 UTF-8 编码时会变成 U+FFFD，路径就对不上了）。
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;

public sealed class JsonException : Exception {
  public readonly int Position;
  public JsonException(string message, int position) : base(message + "（位置 " + position + "）") { Position = position; }
}

public static class Json {
  public const int MaxDepth = 64;

  // ---------- 解码 ----------

  public static object Parse(string text) {
    if (text == null) throw new ArgumentNullException("text");
    Parser p = new Parser(text);
    p.SkipWs();
    object v = p.ParseValue(0);
    p.SkipWs();
    if (p.Pos != text.Length) throw new JsonException("值后面还有多余的内容", p.Pos);
    return v;
  }

  sealed class Parser {
    readonly string s;
    public int Pos;
    public Parser(string s) { this.s = s; }

    public void SkipWs() {
      while (Pos < s.Length) {
        char c = s[Pos];
        if (c == ' ' || c == '\t' || c == '\n' || c == '\r') Pos++;
        else break;
      }
    }

    JsonException Err(string m) { return new JsonException(m, Pos); }

    public object ParseValue(int depth) {
      if (depth > MaxDepth) throw Err("嵌套太深");
      if (Pos >= s.Length) throw Err("意外的结尾");
      char c = s[Pos];
      switch (c) {
        case '{': return ParseObject(depth + 1);
        case '[': return ParseArray(depth + 1);
        case '"': return ParseString();
        case 't': Expect("true"); return true;
        case 'f': Expect("false"); return false;
        case 'n': Expect("null"); return null;
        default:
          if (c == '-' || (c >= '0' && c <= '9')) return ParseNumber();
          throw Err("不认识的字符 '" + c + "'");
      }
    }

    void Expect(string word) {
      if (string.CompareOrdinal(s, Pos, word, 0, word.Length) != 0 || Pos + word.Length > s.Length) throw Err("应为 " + word);
      Pos += word.Length;
    }

    Dictionary<string, object> ParseObject(int depth) {
      Dictionary<string, object> obj = new Dictionary<string, object>(StringComparer.Ordinal);
      Pos++; // {
      SkipWs();
      if (Pos < s.Length && s[Pos] == '}') { Pos++; return obj; }
      while (true) {
        SkipWs();
        if (Pos >= s.Length || s[Pos] != '"') throw Err("应为键名");
        string key = ParseString();
        SkipWs();
        if (Pos >= s.Length || s[Pos] != ':') throw Err("应为 ':'");
        Pos++;
        SkipWs();
        obj[key] = ParseValue(depth);
        SkipWs();
        if (Pos >= s.Length) throw Err("对象没有结束");
        if (s[Pos] == ',') { Pos++; continue; }
        if (s[Pos] == '}') { Pos++; return obj; }
        throw Err("应为 ',' 或 '}'");
      }
    }

    List<object> ParseArray(int depth) {
      List<object> arr = new List<object>();
      Pos++; // [
      SkipWs();
      if (Pos < s.Length && s[Pos] == ']') { Pos++; return arr; }
      while (true) {
        SkipWs();
        arr.Add(ParseValue(depth));
        SkipWs();
        if (Pos >= s.Length) throw Err("数组没有结束");
        if (s[Pos] == ',') { Pos++; continue; }
        if (s[Pos] == ']') { Pos++; return arr; }
        throw Err("应为 ',' 或 ']'");
      }
    }

    string ParseString() {
      Pos++; // "
      StringBuilder sb = null;
      int runStart = Pos;
      while (true) {
        if (Pos >= s.Length) throw Err("字符串没有结束");
        char c = s[Pos];
        if (c == '"') {
          string tail = s.Substring(runStart, Pos - runStart);
          Pos++;
          if (sb == null) return tail;
          sb.Append(tail);
          return sb.ToString();
        }
        if (c < 0x20) throw Err("字符串里有未转义的控制字符");
        if (c != '\\') { Pos++; continue; }
        if (sb == null) sb = new StringBuilder();
        sb.Append(s, runStart, Pos - runStart);
        Pos++;
        if (Pos >= s.Length) throw Err("转义没有结束");
        char e = s[Pos++];
        switch (e) {
          case '"': sb.Append('"'); break;
          case '\\': sb.Append('\\'); break;
          case '/': sb.Append('/'); break;
          case 'b': sb.Append('\b'); break;
          case 'f': sb.Append('\f'); break;
          case 'n': sb.Append('\n'); break;
          case 'r': sb.Append('\r'); break;
          case 't': sb.Append('\t'); break;
          case 'u': {
            if (Pos + 4 > s.Length) throw Err("\\u 后面不够 4 位");
            int code = 0;
            for (int i = 0; i < 4; i++) {
              int h = Hex(s[Pos + i]);
              if (h < 0) throw Err("\\u 后面不是十六进制");
              code = code * 16 + h;
            }
            Pos += 4;
            sb.Append((char)code); // 代理对由两个 \u 依次拼上；落单的代理项照 JSON.parse 原样保留
            break;
          }
          default: throw Err("不认识的转义 \\" + e);
        }
        runStart = Pos;
      }
    }

    static int Hex(char c) {
      if (c >= '0' && c <= '9') return c - '0';
      if (c >= 'a' && c <= 'f') return c - 'a' + 10;
      if (c >= 'A' && c <= 'F') return c - 'A' + 10;
      return -1;
    }

    double ParseNumber() {
      int start = Pos;
      if (s[Pos] == '-') Pos++;
      if (Pos >= s.Length) throw Err("数字不完整");
      if (s[Pos] == '0') Pos++;
      else if (s[Pos] >= '1' && s[Pos] <= '9') { while (Pos < s.Length && Char.IsDigit(s[Pos]) && s[Pos] < 128) Pos++; }
      else throw Err("数字不完整");
      if (Pos < s.Length && s[Pos] == '.') {
        Pos++;
        int d = Pos;
        while (Pos < s.Length && s[Pos] >= '0' && s[Pos] <= '9') Pos++;
        if (Pos == d) throw Err("小数点后面没有数字");
      }
      if (Pos < s.Length && (s[Pos] == 'e' || s[Pos] == 'E')) {
        Pos++;
        if (Pos < s.Length && (s[Pos] == '+' || s[Pos] == '-')) Pos++;
        int d = Pos;
        while (Pos < s.Length && s[Pos] >= '0' && s[Pos] <= '9') Pos++;
        if (Pos == d) throw Err("指数后面没有数字");
      }
      // 超出 double 范围的数（比如 1e400）：.NET Framework 抛 OverflowException、新的运行时给无穷大，这里一律当坏 JSON
      double v;
      try {
        v = double.Parse(s.Substring(start, Pos - start), NumberStyles.Float, CultureInfo.InvariantCulture);
      } catch (OverflowException) {
        throw Err("数字超出范围");
      }
      if (double.IsInfinity(v) || double.IsNaN(v)) throw Err("数字超出范围");
      return v;
    }
  }

  // ---------- 编码 ----------

  /// <summary>按加入的顺序写键的对象（编码用）。</summary>
  public sealed class Obj {
    readonly List<KeyValuePair<string, object>> items = new List<KeyValuePair<string, object>>();
    public Obj Add(string key, object value) { items.Add(new KeyValuePair<string, object>(key, value)); return this; }
    public IList<KeyValuePair<string, object>> Items { get { return items; } }
  }

  public static string Stringify(object value) {
    StringBuilder sb = new StringBuilder();
    Write(sb, value, 0);
    return sb.ToString();
  }

  static void Write(StringBuilder sb, object v, int depth) {
    if (depth > MaxDepth) throw new ArgumentException("嵌套太深");
    if (v == null) { sb.Append("null"); return; }
    string str = v as string;
    if (str != null) { WriteString(sb, str); return; }
    if (v is bool) { sb.Append((bool)v ? "true" : "false"); return; }
    if (v is int) { sb.Append(((int)v).ToString(CultureInfo.InvariantCulture)); return; }
    if (v is long) { sb.Append(((long)v).ToString(CultureInfo.InvariantCulture)); return; }
    if (v is double) {
      double d = (double)v;
      if (double.IsNaN(d) || double.IsInfinity(d)) { sb.Append("null"); return; } // 和 JSON.stringify 一样
      sb.Append(d.ToString("R", CultureInfo.InvariantCulture));
      return;
    }
    Obj o = v as Obj;
    if (o != null) {
      sb.Append('{');
      for (int i = 0; i < o.Items.Count; i++) {
        if (i > 0) sb.Append(',');
        WriteString(sb, o.Items[i].Key);
        sb.Append(':');
        Write(sb, o.Items[i].Value, depth + 1);
      }
      sb.Append('}');
      return;
    }
    IDictionary<string, object> dict = v as IDictionary<string, object>;
    if (dict != null) {
      sb.Append('{');
      bool first = true;
      foreach (KeyValuePair<string, object> kv in dict) {
        if (!first) sb.Append(',');
        first = false;
        WriteString(sb, kv.Key);
        sb.Append(':');
        Write(sb, kv.Value, depth + 1);
      }
      sb.Append('}');
      return;
    }
    System.Collections.IEnumerable list = v as System.Collections.IEnumerable;
    if (list != null) {
      sb.Append('[');
      bool first = true;
      foreach (object item in list) {
        if (!first) sb.Append(',');
        first = false;
        Write(sb, item, depth + 1);
      }
      sb.Append(']');
      return;
    }
    throw new ArgumentException("不支持的类型：" + v.GetType().FullName);
  }

  public static void WriteString(StringBuilder sb, string s) {
    sb.Append('"');
    for (int i = 0; i < s.Length; i++) {
      char c = s[i];
      switch (c) {
        case '"': sb.Append("\\\""); continue;
        case '\\': sb.Append("\\\\"); continue;
        case '\n': sb.Append("\\n"); continue;
        case '\r': sb.Append("\\r"); continue;
        case '\t': sb.Append("\\t"); continue;
        case '\b': sb.Append("\\b"); continue;
        case '\f': sb.Append("\\f"); continue;
      }
      if (c < 0x20) { AppendU(sb, c); continue; }
      // U+2028、U+2029 也写成 \u：Node 的 readline 把它们当行尾，原样写出去一行会被切成几段（Windows 的文件夹名里允许这两个字符）
      if (c == '\u2028' || c == '\u2029') { AppendU(sb, c); continue; }
      if (Char.IsHighSurrogate(c)) {
        if (i + 1 < s.Length && Char.IsLowSurrogate(s[i + 1])) { sb.Append(c).Append(s[i + 1]); i++; }
        else AppendU(sb, c);
        continue;
      }
      if (Char.IsLowSurrogate(c)) { AppendU(sb, c); continue; }
      sb.Append(c);
    }
    sb.Append('"');
  }

  static void AppendU(StringBuilder sb, char c) {
    sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
  }
}
