// SPDX-License-Identifier: MIT
// 固定代码；路径和预算只经 stdin JSON 传入，永不拼进 PowerShell/C# 源码。
export const WINDOWS_SEARCH_CSHARP = String.raw`
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

public static class OpenDotsLocalSearchV1 {
  const uint BadAttributes = 0x00441440; // device, reparse, offline, recall-on-open/data
  const uint Directory = 0x10;
  const uint Access = 0x00100081; // synchronize, read attributes, read data/list directory
  const uint OpenOptions = 0x00600020; // synchronous, open reparse itself, no remote-storage recall
  const int MissingName = unchecked((int)0xc0000034), MissingPath = unchecked((int)0xc000003a);

  [StructLayout(LayoutKind.Sequential)] struct UnicodeString { public ushort Length, MaximumLength; public IntPtr Buffer; }
  [StructLayout(LayoutKind.Sequential)] struct ObjectAttributes {
    public int Length; public IntPtr RootDirectory, ObjectName; public uint Attributes; public IntPtr SecurityDescriptor, SecurityQualityOfService;
  }
  [StructLayout(LayoutKind.Sequential)] struct IoStatus { public IntPtr Status, Information; }
  [StructLayout(LayoutKind.Sequential)] struct FileInformation {
    public uint Attributes, CreationLow, CreationHigh, AccessLow, AccessHigh, WriteLow, WriteHigh, Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern uint QueryDosDeviceW(string name, StringBuilder target, int size);
  [DllImport("ntdll.dll")] static extern int NtCreateFile(out IntPtr handle, uint access, ref ObjectAttributes attributes, out IoStatus status, IntPtr allocation, uint fileAttributes, uint share, uint disposition, uint options, IntPtr ea, uint eaLength);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetFileInformationByHandle(IntPtr handle, out FileInformation information);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetFileInformationByHandleEx(IntPtr handle, int kind, IntPtr buffer, uint size);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern uint GetFinalPathNameByHandleW(IntPtr handle, StringBuilder path, uint size, uint flags);
  [DllImport("kernel32.dll")] static extern uint GetFileType(IntPtr handle);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

  public sealed class Request {
    public string root { get; set; } public string cwd { get; set; } public string tmpDir { get; set; } public string stateDir { get; set; }
    public string[] denyRead { get; set; } public bool contents { get; set; } public int? maxDepth { get; set; }
    public int maxEntries { get; set; } public int maxFileBytes { get; set; } public int maxTotalBytes { get; set; }
  }
  public sealed class Entry {
    public string path { get; set; } public bool directory { get; set; } public string text { get; set; }
  }
  public sealed class Snapshot {
    public List<Entry> entries = new List<Entry>(); public bool truncated; public int skipped;
  }
  sealed class Denied : Exception { public Denied(string reason) : base(reason) {} }
  sealed class NativeFailure : Exception {
    public int Status; public NativeFailure(int status) : base("无法安全打开本地路径") { Status = status; }
  }
  sealed class Parsed {
    public string Drive, Volume; public string[] Parts;
  }
  sealed class Node : IDisposable {
    public IntPtr Handle; public string Full; public FileInformation Info;
    public bool IsDirectory { get { return (Info.Attributes & Directory) != 0; } }
    public void Dispose() { if (Handle != IntPtr.Zero) { CloseHandle(Handle); Handle = IntPtr.Zero; } }
  }
  sealed class Session : IDisposable {
    readonly Request request; readonly Snapshot result = new Snapshot();
    readonly List<Node> pins = new List<Node>(); readonly List<string> own = new List<string>(), readable = new List<string>(), denied = new List<string>();
    readonly Dictionary<string,string> volumes = new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase);
    int visited, bytes; bool stopped; string snapshotRoot;
    public Session(Request r) { request = r; }
    public void Dispose() { for (int i=pins.Count-1; i>=0; --i) pins[i].Dispose(); }
    static bool Inside(string child, string parent) {
      return String.Equals(child, parent, StringComparison.OrdinalIgnoreCase) || child.StartsWith(parent.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase);
    }
    static bool ValidSegment(string value) {
      if (String.IsNullOrEmpty(value) || value == "." || value == ".." || value.EndsWith(".") || value.EndsWith(" ")) return false;
      foreach (char c in value) if (c < 32 || "\\/:<>\"|?*".IndexOf(c) >= 0) return false;
      return !Regex.IsMatch(value, @"^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)(\.|$)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    }
    Parsed Parse(string raw) {
      if (String.IsNullOrEmpty(raw) || raw.Length > 4096 || !Regex.IsMatch(raw, @"^[A-Za-z]:[\\/]")) throw new Denied("离线搜索需要明确的本地盘符绝对路径");
      string normalized = raw.Replace('/', '\\');
      string rest = normalized.Substring(3).TrimEnd('\\');
      string[] parts = rest.Length == 0 ? new string[0] : rest.Split('\\');
      foreach (string part in parts) if (!ValidSegment(part)) throw new Denied("离线搜索不能访问设备名、数据流或含歧义的 Windows 路径");
      string drive = normalized.Substring(0,2).ToUpperInvariant(), volume;
      if (!volumes.TryGetValue(drive, out volume)) {
        StringBuilder mapping = new StringBuilder(4096);
        if (QueryDosDeviceW(drive, mapping, mapping.Capacity) == 0 || !Regex.IsMatch(mapping.ToString(), @"^\\Device\\HarddiskVolume[0-9]+$", RegexOptions.CultureInvariant))
          throw new Denied("离线搜索不能访问映射网络盘、SUBST 或无法确认的本地卷");
        volume = mapping.ToString(); volumes.Add(drive, volume);
      }
      return new Parsed { Drive=drive, Volume=volume, Parts=parts };
    }
    Node Open(IntPtr parent, string name, string volume, bool requireDirectory, bool policy=false) {
      if (pins.Count>=4096) throw new Denied("离线搜索的路径核对超过句柄预算");
      IntPtr text = Marshal.StringToHGlobalUni(name), unicode = IntPtr.Zero, handle = IntPtr.Zero;
      try {
        UnicodeString us = new UnicodeString { Length=checked((ushort)(name.Length*2)), MaximumLength=checked((ushort)(name.Length*2+2)), Buffer=text };
        unicode = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UnicodeString))); Marshal.StructureToPtr(us, unicode, false);
        ObjectAttributes attributes = new ObjectAttributes { Length=Marshal.SizeOf(typeof(ObjectAttributes)), RootDirectory=parent, ObjectName=unicode, Attributes=0x1040 }; // case insensitive + don't reparse
        IoStatus io;
        uint share=policy ? 3u : 1u; // metadata-only deny aliases may have active writers; never share delete
        uint access=policy ? 0x00100080u : Access; // deny aliases need attributes and synchronization, never file data
        // FILE_DIRECTORY_FILE conflicts with NO_RECALL on the supported Windows host.
        // Verify directory type on this same pinned handle instead of changing no-follow/recall protection.
        int status = NtCreateFile(out handle, access, ref attributes, out io, IntPtr.Zero, 0, share, 1, OpenOptions, IntPtr.Zero, 0);
        if (status < 0) throw new NativeFailure(status);
        FileInformation info;
        if (GetFileType(handle) != 1 || !GetFileInformationByHandle(handle, out info) || (info.Attributes & BadAttributes) != 0)
          throw new Denied("离线搜索跳过链接、占位文件和特殊文件");
        if (requireDirectory && (info.Attributes & Directory) == 0) throw new Denied("离线搜索路径的父项不是目录");
        if ((info.Attributes & Directory) == 0 && info.Links != 1) throw new Denied("离线搜索不能读取有多个硬链接的文件");
        // This policy compares Windows names without case. Reject per-directory case
        // sensitivity rather than treating distinct authorization trees as aliases.
        if ((info.Attributes & Directory)!=0) {
          IntPtr caseInfo=Marshal.AllocHGlobal(4);
          try {
            if (GetFileInformationByHandleEx(handle,23,caseInfo,4)) {
              if ((Marshal.ReadInt32(caseInfo)&1)!=0) throw new Denied("离线搜索暂不支持区分大小写的 Windows 目录");
            } else if (Marshal.GetLastWin32Error()!=87) throw new Denied("无法核对 Windows 目录的大小写规则");
          } finally { Marshal.FreeHGlobal(caseInfo); }
        }
        StringBuilder final = new StringBuilder(32768);
        uint length = GetFinalPathNameByHandleW(handle, final, (uint)final.Capacity, 2); // normalized NT volume name; only after pinning local disk
        if (length == 0 || length >= final.Capacity) throw new Denied("无法核对本地文件的规范名称");
        string full = final.ToString().TrimEnd('\\');
        if (!Inside(full, volume)) throw new Denied("文件的本地卷在核对期间发生变化");
        Node node = new Node { Handle=handle, Full=full, Info=info }; handle=IntPtr.Zero; return node;
      } finally {
        if (handle != IntPtr.Zero && handle != new IntPtr(-1)) CloseHandle(handle);
        if (unicode != IntPtr.Zero) Marshal.FreeHGlobal(unicode); Marshal.FreeHGlobal(text);
      }
    }
    Node PinPath(Parsed parsed) {
      // Never reopen a checked drive letter: its DOS mapping could change. Pin the confirmed device itself.
      Node current = Open(IntPtr.Zero, parsed.Volume + "\\", parsed.Volume, true); pins.Add(current);
      for (int i=0; i<parsed.Parts.Length; ++i) {
        current = Open(current.Handle, parsed.Parts[i], parsed.Volume, i<parsed.Parts.Length-1); pins.Add(current);
      }
      return current;
    }
    string DenyAlias(string raw) {
      Parsed parsed = Parse(raw);
      Node current = Open(IntPtr.Zero, parsed.Volume + "\\", parsed.Volume, true); pins.Add(current);
      for (int i=0; i<parsed.Parts.Length; ++i) {
        try { current=Open(current.Handle, parsed.Parts[i], parsed.Volume, i<parsed.Parts.Length-1, i==parsed.Parts.Length-1); pins.Add(current); }
        catch (NativeFailure e) {
          if (e.Status != MissingName && e.Status != MissingPath) throw;
          return current.Full + "\\" + String.Join("\\", parsed.Parts, i, parsed.Parts.Length-i);
        }
      }
      return current.Full;
    }
    bool IsDenied(string candidate) {
      foreach (string forbidden in denied) if (Inside(candidate, forbidden)) {
        bool exempt=false;
        foreach (string directory in own) if (Inside(candidate,directory) && Inside(directory,forbidden) && !String.Equals(directory,forbidden,StringComparison.OrdinalIgnoreCase)) { exempt=true; break; }
        if (!exempt) return true;
      }
      return false;
    }
    string Display(string full, Parsed root) {
      if (!Inside(full, root.Volume) || !Inside(full,snapshotRoot)) throw new Denied("搜索结果离开了已经核对的本地搜索范围");
      // Preserve the requested root spelling (possibly 8.3); all permission decisions
      // use the normalized handle names. The caller matches relative to this root.
      string displayRoot=request.root.Replace('/','\\').TrimEnd('\\');
      return displayRoot + full.Substring(snapshotRoot.Length) + (full==snapshotRoot && displayRoot.Length==2 ? "\\" : "");
    }
    bool Take() {
      if (visited >= request.maxEntries) { result.truncated=stopped=true; return false; }
      ++visited; return true;
    }
    void AddFile(Node file, Parsed root) {
      if (!request.contents) { result.entries.Add(new Entry { path=Display(file.Full, root), directory=false }); return; }
      ulong size = ((ulong)file.Info.SizeHigh << 32) | file.Info.SizeLow;
      int available = Math.Min(request.maxFileBytes, request.maxTotalBytes-bytes);
      if (size > (ulong)available) { ++result.skipped; result.truncated=true; return; }
      byte[] buffer = new byte[(int)size+1]; int length=0;
      using (SafeFileHandle safe = new SafeFileHandle(file.Handle, false))
      using (FileStream stream = new FileStream(safe, FileAccess.Read, 4096, false)) {
        while (length < buffer.Length) { int count=stream.Read(buffer, length, buffer.Length-length); if (count==0) break; length+=count; }
      }
      bytes += length;
      FileInformation after;
      if (length != (int)size || !GetFileInformationByHandle(file.Handle, out after) || after.Links != 1 || (after.Attributes & BadAttributes) != 0 || after.SizeHigh != file.Info.SizeHigh || after.SizeLow != file.Info.SizeLow)
        throw new Denied("文件在读取期间发生变化");
      for (int i=0; i<length; ++i) if (buffer[i]==0) { ++result.skipped; return; }
      string text;
      try { text = new UTF8Encoding(false, true).GetString(buffer, 0, length); }
      catch (DecoderFallbackException) { ++result.skipped; return; }
      result.entries.Add(new Entry { path=Display(file.Full, root), directory=false, text=text });
      if (bytes >= request.maxTotalBytes) result.truncated=stopped=true;
    }
    void Walk(Node directory, Parsed root, int depth) {
      const int capacity=65536; IntPtr buffer=Marshal.AllocHGlobal(capacity);
      try {
        bool first=true;
        while (!stopped) {
          if (!GetFileInformationByHandleEx(directory.Handle, first ? 11 : 10, buffer, capacity)) {
            if (Marshal.GetLastWin32Error()==18) return;
            throw new Denied("无法安全枚举本地目录");
          }
          first=false; int offset=0;
          for (;;) {
            if (offset < 0 || offset > capacity-104) throw new Denied("本地目录返回了无效记录");
            IntPtr record=IntPtr.Add(buffer, offset); uint next=unchecked((uint)Marshal.ReadInt32(record,0)), attributes=unchecked((uint)Marshal.ReadInt32(record,56));
            int length=Marshal.ReadInt32(record,60);
            if (length<0 || (length&1)!=0 || length>capacity-offset-104) throw new Denied("本地目录返回了无效名称");
            string name=Marshal.PtrToStringUni(IntPtr.Add(record,104), length/2);
            if (name!="." && name!="..") {
              if (!Take()) return;
              if (!ValidSegment(name) || (attributes & BadAttributes)!=0 || IsDenied(directory.Full + "\\" + name)) ++result.skipped;
              else {
                try {
                  using (Node child=Open(directory.Handle, name, root.Volume, (attributes & Directory)!=0)) {
                    if (IsDenied(child.Full)) ++result.skipped;
                    else if (child.IsDirectory) {
                      result.entries.Add(new Entry { path=Display(child.Full,root), directory=true });
                      if (depth < (request.maxDepth ?? 32)) Walk(child,root,depth+1);
                      else result.truncated=true;
                    } else AddFile(child,root);
                  }
                } catch (NativeFailure) { ++result.skipped; } catch (Denied) { ++result.skipped; } catch (IOException) { ++result.skipped; }
              }
            }
            if (stopped || next==0) break;
            if (next<104 || next>capacity-offset) throw new Denied("本地目录返回了无效偏移");
            offset+=checked((int)next);
          }
        }
      } finally { Marshal.FreeHGlobal(buffer); }
    }
    public Snapshot Read() {
      if (request.maxEntries<1 || request.maxEntries>10000 || request.maxFileBytes<1 || request.maxFileBytes>1048576 || request.maxTotalBytes<1 || request.maxTotalBytes>8388608 || (request.maxDepth ?? 32)<1 || (request.maxDepth ?? 32)>32 || request.denyRead==null || request.denyRead.Length>1024)
        throw new Denied("离线搜索预算无效");
      Parsed parsedRoot=Parse(request.root);
      Node cwd=PinPath(Parse(request.cwd)); if (!cwd.IsDirectory) throw new Denied("离线搜索工作目录不是普通目录"); readable.Add(cwd.Full);
      foreach (string raw in new string[] { request.tmpDir,request.stateDir }) if (!String.IsNullOrEmpty(raw)) {
        Node allowed=PinPath(Parse(raw)); if (!allowed.IsDirectory) throw new Denied("离线搜索私有目录不是普通目录"); readable.Add(allowed.Full); own.Add(allowed.Full);
      }
      Node root=PinPath(parsedRoot); bool authorized=false;
      foreach (string allowed in readable) if (Inside(root.Full,allowed)) { authorized=true; break; }
      if (!authorized) throw new Denied("离线搜索只允许工作目录、私有临时目录或当前智能体状态目录");
      foreach (string raw in request.denyRead) if (!String.IsNullOrEmpty(raw)) denied.Add(DenyAlias(raw));
      if (IsDenied(root.Full)) throw new Denied("这个搜索路径在拒绝读取清单里，不能读");
      snapshotRoot=root.Full;
      if (root.IsDirectory) Walk(root,parsedRoot,1); else if (Take()) AddFile(root,parsedRoot);
      return result;
    }
  }
  public static string Run(string json) {
    JavaScriptSerializer serializer=new JavaScriptSerializer { MaxJsonLength=33554432, RecursionLimit=64 };
    try {
      if (json.Length>524288) throw new Denied("离线搜索请求过大");
      Request request=serializer.Deserialize<Request>(json);
      if (request==null) throw new Denied("离线搜索请求无效");
      using (Session session=new Session(request)) return serializer.Serialize(new { ok=true, snapshot=session.Read() });
    } catch (Denied e) { return serializer.Serialize(new { ok=false, reason=e.Message }); }
      catch { return serializer.Serialize(new { ok=false, reason="无法安全核对或读取本地搜索路径" }); }
  }
}
`;

// Add-Type on Windows PowerShell 5 may write compiler temporaries. Before invoking it,
// use Reflection.Emit (no compiler/temp files) to pin every component of TEMP on a
// confirmed disk volume. All handles deny write/delete sharing until compilation and
// the request finish. PowerShell, CLR/CodeDOM, inherited TEMP and host DOS-device
// mappings are trusted runtime inputs, just like the fixed executable's SystemRoot.
// The compiler requires an ordinary drive spelling; checks around it detect mapping
// drift but do not defend against an attacker who can replace host mappings and restore
// them between checks. Search-request paths still open only through confirmed NT
// volumes and relative pinned handles. Compiler TEMP is never taken from request JSON.
export const WINDOWS_SEARCH_POWERSHELL = String.raw`
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=New-Object Text.UTF8Encoding($false)
$pins=New-Object 'System.Collections.Generic.List[System.IntPtr]'
$native=$null
try {
  $assembly=[AppDomain]::CurrentDomain.DefineDynamicAssembly((New-Object Reflection.AssemblyName('OpenDotsSearchBootstrap')), [Reflection.Emit.AssemblyBuilderAccess]::Run)
  $module=$assembly.DefineDynamicModule('Native')
  $builder=$module.DefineType('OpenDotsSearchBootstrapNative',[Reflection.TypeAttributes]'Public,Abstract,Sealed')
  function Declare($name,$dll,$result,[type[]]$arguments) {
    $method=$builder.DefinePInvokeMethod($name,$dll,[Reflection.MethodAttributes]'Public,Static,PinvokeImpl',[Reflection.CallingConventions]::Standard,$result,$arguments,[Runtime.InteropServices.CallingConvention]::Winapi,[Runtime.InteropServices.CharSet]::Unicode)
    $method.SetImplementationFlags($method.GetMethodImplementationFlags() -bor [Reflection.MethodImplAttributes]::PreserveSig)
  }
  Declare 'QueryDosDeviceW' 'kernel32.dll' ([uint32]) @([string],[Text.StringBuilder],[int])
  Declare 'NtCreateFile' 'ntdll.dll' ([int]) @([IntPtr].MakeByRefType(),[uint32],[IntPtr],[IntPtr],[IntPtr],[uint32],[uint32],[uint32],[uint32],[IntPtr],[uint32])
  Declare 'GetFileInformationByHandle' 'kernel32.dll' ([bool]) @([IntPtr],[IntPtr])
  Declare 'CloseHandle' 'kernel32.dll' ([bool]) @([IntPtr])
  Declare 'CreateJobObjectW' 'kernel32.dll' ([IntPtr]) @([IntPtr],[string])
  Declare 'SetInformationJobObject' 'kernel32.dll' ([bool]) @([IntPtr],[int],[IntPtr],[uint32])
  Declare 'AssignProcessToJobObject' 'kernel32.dll' ([bool]) @([IntPtr],[IntPtr])
  Declare 'GetCurrentProcess' 'kernel32.dll' ([IntPtr]) @()
  $native=$builder.CreateType()
  # CodeDOM may spawn csc.exe. Killing PowerShell must also end compiler children.
  $job=$native::CreateJobObjectW([IntPtr]::Zero,$null)
  if($job -eq [IntPtr]::Zero){throw 'Cannot create search process job'}
  $jobSize=112;if([IntPtr]::Size -eq 8){$jobSize=144}
  $limits=[Runtime.InteropServices.Marshal]::AllocHGlobal($jobSize)
  try {
    [Runtime.InteropServices.Marshal]::Copy((New-Object byte[] $jobSize),0,$limits,$jobSize)
    [Runtime.InteropServices.Marshal]::WriteInt32($limits,16,0x2000)
    if(-not $native::SetInformationJobObject($job,9,$limits,[uint32]$jobSize)){throw 'Cannot configure search process job'}
    $self=$native::GetCurrentProcess()
    if(-not $native::AssignProcessToJobObject($job,$self)){throw 'Cannot assign search process job'}
  } finally {[Runtime.InteropServices.Marshal]::FreeHGlobal($limits)}
  # Keep $job open until process exit: closing it would terminate this process too.
  function Pin([IntPtr]$parent,[string]$name,[string]$stage) {
    $text=[Runtime.InteropServices.Marshal]::StringToHGlobalUni($name)
    $wide=[IntPtr]::Size -eq 8
    $usSize=8; $oaSize=24; $ptrOffset=4
    if($wide){$usSize=16;$oaSize=48;$ptrOffset=8}
    $unicode=[Runtime.InteropServices.Marshal]::AllocHGlobal($usSize)
    $attributes=[Runtime.InteropServices.Marshal]::AllocHGlobal($oaSize)
    $io=[Runtime.InteropServices.Marshal]::AllocHGlobal(2*[IntPtr]::Size)
    $info=[Runtime.InteropServices.Marshal]::AllocHGlobal(52)
    $opened=[IntPtr]::Zero
    try {
      [Runtime.InteropServices.Marshal]::Copy((New-Object byte[] $oaSize),0,$attributes,$oaSize)
      [Runtime.InteropServices.Marshal]::WriteInt16($unicode,0,[int16]($name.Length*2))
      [Runtime.InteropServices.Marshal]::WriteInt16($unicode,2,[int16]($name.Length*2+2))
      [Runtime.InteropServices.Marshal]::WriteIntPtr($unicode,$ptrOffset,$text)
      [Runtime.InteropServices.Marshal]::WriteInt32($attributes,0,$oaSize)
      [Runtime.InteropServices.Marshal]::WriteIntPtr($attributes,$ptrOffset,$parent)
      [Runtime.InteropServices.Marshal]::WriteIntPtr($attributes,2*$ptrOffset,$unicode)
      [Runtime.InteropServices.Marshal]::WriteInt32($attributes,3*$ptrOffset,0x1040)
      # Keep NO_RECALL and OPEN_REPARSE_POINT. Directory type is checked on this pinned handle below.
      $status=$native::NtCreateFile([ref]$opened,[uint32]0x100081,$attributes,$io,[IntPtr]::Zero,[uint32]0,[uint32]1,[uint32]1,[uint32]0x600020,[IntPtr]::Zero,[uint32]0)
      if($status -lt 0){
        $code='{0:X8}' -f [BitConverter]::ToUInt32([BitConverter]::GetBytes([int]$status),0)
        throw ('Cannot pin compiler temporary directory ('+$stage+', NTSTATUS 0x'+$code+', pointer '+[IntPtr]::Size+')')
      }
      if(-not $native::GetFileInformationByHandle($opened,$info)){throw 'Cannot inspect compiler temporary directory'}
      $flags=[Runtime.InteropServices.Marshal]::ReadInt32($info,0)
      if(($flags -band 0x441440) -ne 0 -or ($flags -band 0x10) -eq 0){throw 'Unsafe compiler temporary directory'}
      $pins.Add($opened);$result=$opened;$opened=[IntPtr]::Zero;return $result
    } finally {
      if($opened -ne [IntPtr]::Zero -and $opened -ne [IntPtr](-1)){$null=$native::CloseHandle($opened)}
      foreach($memory in @($info,$io,$attributes,$unicode,$text)){[Runtime.InteropServices.Marshal]::FreeHGlobal($memory)}
    }
  }
  $temporary=[IO.Path]::GetTempPath().Replace('/','\').TrimEnd([char]92)
  if($temporary.Length -gt 4096 -or $temporary -notmatch '^[A-Za-z]:\\'){throw 'Unsafe compiler temporary directory'}
  $parts=$temporary.Substring(3).Split([char]92)
  foreach($part in $parts){
    if(-not $part -or $part -eq '.' -or $part -eq '..' -or $part -match '[. ]$|[\x00-\x1f/:<>"|?*]' -or $part -match '^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)(\.|$)'){throw 'Unsafe compiler temporary directory'}
  }
  $mapping=New-Object Text.StringBuilder(4096)
  $count=$native::QueryDosDeviceW($temporary.Substring(0,2),$mapping,4096)
  if($count -eq 0 -or $mapping.ToString() -notmatch '^\\Device\\HarddiskVolume[0-9]+$'){throw 'Compiler temporary directory is not a confirmed local volume'}
  $parent=Pin ([IntPtr]::Zero) ($mapping.ToString()+'\') 'volume root'
  for($partIndex=0;$partIndex -lt $parts.Length;++$partIndex){$parent=Pin $parent $parts[$partIndex] ('temp ancestor '+$partIndex)}
  # CodeDOM rejects GLOBALROOT/volume-GUID filenames. Its ordinary TEMP spelling is
  # trusted host runtime state, independently of the untrusted search request. Every
  # component remains pinned above. Mapping checks detect drift, not transient attacks
  # against the trusted host's DOS-device namespace.
  $env:TEMP=$temporary;$env:TMP=$temporary
  function CheckCompilerVolume {
    $currentMapping=New-Object Text.StringBuilder(4096)
    if($native::QueryDosDeviceW($temporary.Substring(0,2),$currentMapping,4096) -eq 0 -or $currentMapping.ToString() -cne $mapping.ToString()){
      throw 'Trusted compiler temporary volume mapping changed'
    }
  }
  $compressed=[Convert]::FromBase64String('__OPENDOTS_CSHARP_GZIP__')
  $memory=New-Object IO.MemoryStream(,$compressed)
  $gzip=New-Object IO.Compression.GZipStream($memory,[IO.Compression.CompressionMode]::Decompress)
  $reader=New-Object IO.StreamReader($gzip,[Text.Encoding]::UTF8)
  try{$source=$reader.ReadToEnd()}finally{$reader.Dispose();$gzip.Dispose();$memory.Dispose()}
  CheckCompilerVolume
  $null=Add-Type -TypeDefinition $source -ReferencedAssemblies @('System.dll','System.Core.dll','System.Web.Extensions.dll')
  CheckCompilerVolume
  [Console]::OutputEncoding=New-Object Text.UTF8Encoding($false)
  $inputText=New-Object Text.StringBuilder
  $chars=New-Object char[] 4096
  while(($count=[Console]::In.Read($chars,0,$chars.Length)) -gt 0){
    if($inputText.Length+$count -gt 524288){throw 'Search request is too large'}
    $null=$inputText.Append($chars,0,$count)
  }
  [Console]::Out.Write([OpenDotsLocalSearchV1]::Run($inputText.ToString()))
  [Console]::Out.Flush()
} catch {
  # Only fixed bootstrap/compiler exceptions reach here; stdin request text is never
  # included. Keep the short failure phase available to remote test diagnostics.
  $detail=$_.Exception.GetBaseException().Message
  if($detail.Length -gt 240){$detail=$detail.Substring(0,240)}
  $reason=[Regex]::Replace(('本地搜索初始化失败：'+$detail),'[\x00-\x1f]',' ')
  $escaped=$reason.Replace('\','\\').Replace('"','\"')
  [Console]::Out.Write('{"ok":false,"reason":"'+$escaped+'"}')
  [Console]::Out.Flush()
  exit 0
} finally {
  if($null -ne $native){for($i=$pins.Count-1;$i -ge 0;--$i){$null=$native::CloseHandle($pins[$i])}}
}
`;
