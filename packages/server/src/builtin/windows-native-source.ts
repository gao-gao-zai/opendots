// SPDX-License-Identifier: GPL-3.0-or-later
// Builtin resource limits only. The trusted broker owns MXC containment.
export const ODSANDBOX_VERSION = 2;
export const ODSANDBOX_SOURCE = String.raw`// SPDX-License-Identifier: GPL-3.0-or-later
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
public static class OdSandbox {
  const int VERSION=2;
  static readonly IntPtr INVALID_HANDLE=new IntPtr(-1);
  [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct STARTUPINFO { public int cb; public string r,d,t; public int x,y,xs,ys,xc,yc,fill,flags; public short show,r2; public IntPtr r3,hIn,hOut,hErr; }
  [StructLayout(LayoutKind.Sequential)] struct STARTUPINFOEX { public STARTUPINFO si; public IntPtr attr; }
  [StructLayout(LayoutKind.Sequential)] struct PROCINFO { public IntPtr process,thread; public uint pid,tid; }
  [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS { public ulong a,b,c,d,e,f; }
  [StructLayout(LayoutKind.Sequential)] struct BASIC_LIMIT { public long processTime,jobTime; public uint flags; public UIntPtr minWs,maxWs; public uint activeLimit; public UIntPtr affinity; public uint priority,scheduling; }
  [StructLayout(LayoutKind.Sequential)] struct EXT_LIMIT { public BASIC_LIMIT basic; public IO_COUNTERS io; public UIntPtr processMemory,jobMemory,peakProcessMemory,peakJobMemory; }
  [StructLayout(LayoutKind.Sequential)] struct CPU_LIMIT { public uint flags,rate; }
  [StructLayout(LayoutKind.Sequential)] struct ACCOUNTING { public long a,b,c,d; public uint faults,total,active,terminated; }
  [StructLayout(LayoutKind.Sequential)] struct FILE_INFO { public uint attributes; public System.Runtime.InteropServices.ComTypes.FILETIME creation,access,write; public uint volume,sizeHigh,sizeLow,links,indexHigh,indexLow; }
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateFileW(string file,uint access,uint share,IntPtr sa,uint disposition,uint flags,IntPtr template);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetFileInformationByHandle(IntPtr file,out FILE_INFO info);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] static extern uint GetDriveTypeW(string root);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern uint QueryDosDeviceW(string drive,StringBuilder target,int length);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr GetStdHandle(int kind);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool DuplicateHandle(IntPtr a,IntPtr source,IntPtr b,out IntPtr target,uint access,bool inherit,uint flags);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list,int count,int flags,ref IntPtr size);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list,uint flags,IntPtr attr,IntPtr value,IntPtr size,IntPtr previous,IntPtr returned);
  [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateProcessW(string app,StringBuilder command,IntPtr a,IntPtr b,bool inherit,uint flags,IntPtr env,string cwd,ref STARTUPINFOEX startup,out PROCINFO process);
  [DllImport("kernel32.dll",SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll",SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle,uint timeout);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process,out uint code);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool TerminateProcess(IntPtr process,uint code);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateJobObjectW(IntPtr attrs,string name);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr OpenJobObjectW(uint access,bool inherit,string name);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool IsProcessInJob(IntPtr process,IntPtr job,out bool result);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int kind,ref EXT_LIMIT limit,int size);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int kind,ref CPU_LIMIT limit,int size);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job,int kind,out ACCOUNTING accounting,int size,IntPtr returned);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool TerminateJobObject(IntPtr job,uint code);
  sealed class Policy { public string file,hash,name,root,workspace,tmp,runtime,executable,broker,sdk; public long memory; public int processes,cpu,timeout; public Dictionary<string,string> env; }
  static readonly List<IntPtr> locks=new List<IntPtr>();
  static readonly HashSet<string> dirs=new HashSet<string>(StringComparer.OrdinalIgnoreCase);
  static readonly List<FileStream> streams=new List<FileStream>();
  static readonly HashSet<string> files=new HashSet<string>(StringComparer.OrdinalIgnoreCase);
  static readonly string[] ENV_NAMES={"SYSTEMDRIVE","SYSTEMROOT","WINDIR","LOCALAPPDATA","APPDATA","PATH","HOME","USERPROFILE","TEMP","TMP","TMPDIR","COMSPEC","PATHEXT","LANG","LC_ALL","LC_CTYPE","TZ","PSMODULEPATH","GIT_EXEC_PATH","GIT_CONFIG_NOSYSTEM","GIT_CONFIG_GLOBAL","GIT_CONFIG_SYSTEM","GIT_TERMINAL_PROMPT"};
  static void Require(bool ok,string reason) { if(!ok)throw new InvalidOperationException(reason); }
  static void Win(bool ok,string reason) { if(!ok)throw new Win32Exception(Marshal.GetLastWin32Error(),reason); }
  static bool Hex(string s,int n) { if(s==null||s.Length!=n)return false;foreach(char c in s)if(!((c>='a'&&c<='f')||(c>='0'&&c<='9')))return false;return true; }
  static string Text(Dictionary<string,object> p,string key) { object v;Require(p.TryGetValue(key,out v)&&v is string,key+" must be string");string s=(string)v;Require(s.IndexOf('\0')<0,key+" contains NUL");return s; }
  static Dictionary<string,object> Obj(Dictionary<string,object> p,string key) { object v;Require(p.TryGetValue(key,out v)&&v is Dictionary<string,object>,key+" must be object");return (Dictionary<string,object>)v; }
  static int Number(Dictionary<string,object> p,string key,int min,int max) { object v;Require(p.TryGetValue(key,out v)&&v is int,key+" must be integer");int n=(int)v;Require(n>=min&&n<=max,key+" outside limit");return n; }
  static bool Inside(string root,string file) { return file.StartsWith(root+"\\",StringComparison.OrdinalIgnoreCase); }
  static string LocalPath(string p) {
    Require(p.Length>3&&char.IsLetter(p[0])&&p[1]==':'&&p[2]=='\\'&&p.IndexOf('/')<0&&p.IndexOf(':',2)<0,"absolute local path required");
    foreach(string part in p.Substring(3).Split('\\'))Require(part.Length>0&&part!="."&&part!=".."&&!part.EndsWith(".")&&!part.EndsWith(" "),"ambiguous path component");
    string root=p.Substring(0,3);Require(GetDriveTypeW(root)==3,"fixed local volume required");StringBuilder mapping=new StringBuilder(32768);Win(QueryDosDeviceW(root.Substring(0,2),mapping,mapping.Capacity)>0,"drive mapping unavailable");Require(mapping.ToString().StartsWith("\\Device\\HarddiskVolume",StringComparison.OrdinalIgnoreCase),"SUBST/network drive refused");return Path.GetFullPath(p);
  }
  static void LockDirectories(string p) {
    string current=p.Substring(0,3);foreach(string part in p.Substring(3).Split('\\')){current=Path.Combine(current,part);if(!dirs.Add(current))continue;IntPtr h=CreateFileW(current,0x80,3,IntPtr.Zero,3,0x200000|0x2000000,IntPtr.Zero);Win(h!=INVALID_HANDLE,"directory unavailable");FILE_INFO i;if(!GetFileInformationByHandle(h,out i)||(i.attributes&0x10)==0||(i.attributes&0x400)!=0){CloseHandle(h);throw new InvalidOperationException("reparse directory refused");}locks.Add(h);}
  }
  static FileStream LockFile(string p,bool unique) {
    p=LocalPath(p);LockDirectories(Path.GetDirectoryName(p));IntPtr h=CreateFileW(p,0x80,3,IntPtr.Zero,3,0x200000,IntPtr.Zero);Win(h!=INVALID_HANDLE,"file unavailable");try{FILE_INFO i;Win(GetFileInformationByHandle(h,out i),"file identity unavailable");Require((i.attributes&(0x10|0x400))==0&&(!unique||i.links==1),"regular file required");}finally{CloseHandle(h);}FileStream s=new FileStream(p,FileMode.Open,FileAccess.Read,FileShare.Read);streams.Add(s);files.Add(p);return s;
  }
  static string Hash(Stream s) { using(SHA256 h=SHA256.Create())return BitConverter.ToString(h.ComputeHash(s)).Replace("-","").ToLowerInvariant(); }
  static void VerifyFile(string p,string expected,bool unique) { Require(Hex(expected,64),"invalid content digest");FileStream s=LockFile(p,unique);Require(s.Length<=256L*1024L*1024L&&Hash(s)==expected,"runtime content changed"); }
  static Policy ReadPolicy(string file,string expected) {
    Require(Hex(expected,64),"invalid policy digest");file=LocalPath(file);FileStream input=LockFile(file,true);Require(input.Length>0&&input.Length<=4*1024*1024,"policy size outside budget");Require(Hash(input)==expected,"policy digest mismatch");input.Position=0;byte[] bytes=new byte[input.Length];int off=0;while(off<bytes.Length){int n=input.Read(bytes,off,bytes.Length-off);Require(n>0,"short policy read");off+=n;}
    JavaScriptSerializer parser=new JavaScriptSerializer();parser.MaxJsonLength=4*1024*1024;parser.RecursionLimit=20;Dictionary<string,object> p=parser.DeserializeObject(new UTF8Encoding(false,true).GetString(bytes))as Dictionary<string,object>;Require(p!=null&&Number(p,"version",VERSION,VERSION)==VERSION,"policy version mismatch");object v;Require(p.TryGetValue("network",out v)&&v is bool&&!(bool)v,"networked builtin sandbox refused");Require(Text(p,"sdkVersion")=="1.2.0","untrusted SDK version");
    Policy r=new Policy();r.file=file;r.hash=expected;r.name=Text(p,"profileName");Require(r.name.StartsWith("opendots-builtin-",StringComparison.Ordinal)&&Hex(r.name.Substring(17),32),"invalid sandbox identity");r.root=LocalPath(Text(p,"sandboxRoot"));r.workspace=LocalPath(Text(p,"workspace"));r.tmp=LocalPath(Text(p,"tmpDir"));r.runtime=LocalPath(Text(p,"runtimeDir"));Require(r.workspace==Path.Combine(r.root,"workspace")&&r.tmp==Path.Combine(r.root,"tmp")&&r.runtime==Path.Combine(r.root,"runtime"),"nonstandard private directory");Require(!Inside(r.root,file),"control policy must be outside workload");foreach(string d in new string[]{r.root,r.workspace,r.tmp,r.runtime})LockDirectories(d);
    r.executable=LocalPath(Text(p,"executable"));r.broker=LocalPath(Text(p,"brokerPath"));r.sdk=LocalPath(Text(p,"sdkEntry"));Require(Inside(r.runtime,r.executable),"Node must be staged");Require(!Inside(r.root,r.broker)&&!Inside(r.root,r.sdk),"broker/SDK must be outside workload");
    r.env=new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase);foreach(KeyValuePair<string,object> pair in Obj(p,"env")){Require(Array.IndexOf(ENV_NAMES,pair.Key)>=0&&pair.Value is string&&!r.env.ContainsKey(pair.Key),"environment not allowlisted");string s=(string)pair.Value;Require(s.IndexOf('\0')<0,"invalid environment value");r.env.Add(pair.Key,s);}foreach(string k in new string[]{"HOME","USERPROFILE","TEMP","TMP","TMPDIR","LOCALAPPDATA","APPDATA"})Require(r.env.ContainsKey(k)&&string.Equals(r.env[k],r.tmp,StringComparison.OrdinalIgnoreCase),"home/temp must be private");
    Dictionary<string,object> runtime=Obj(p,"runtimeFiles");Require(runtime.Count>0&&runtime.Count<=20000,"runtime file budget exceeded");foreach(KeyValuePair<string,object> pair in runtime){Require(pair.Value is string&&!Path.IsPathRooted(pair.Key)&&pair.Key.IndexOf(':')<0&&pair.Key.IndexOf('/')<0,"invalid runtime file");string full=LocalPath(Path.Combine(r.runtime,pair.Key));Require(Inside(r.runtime,full),"runtime path escapes");VerifyFile(full,(string)pair.Value,true);}Require(files.Contains(r.executable),"Node not hash-bound");
    Dictionary<string,object> trusted=Obj(p,"trustedFiles");Require(trusted.Count>0&&trusted.Count<=20000,"trusted file budget exceeded");foreach(KeyValuePair<string,object> pair in trusted){Require(pair.Value is string,"invalid SDK digest");string full=LocalPath(pair.Key);Require(!Inside(r.root,full),"SDK file in workload tree");VerifyFile(full,(string)pair.Value,false);}Require(files.Contains(r.broker)&&files.Contains(r.sdk),"broker/SDK not hash-bound");
    Dictionary<string,object> limit=Obj(p,"limits");r.memory=Number(limit,"memoryMiB",64,2048)*1024L*1024L;r.processes=Number(limit,"maxProcesses",1,64);r.cpu=Number(limit,"cpuPercent",1,100);r.timeout=Number(limit,"timeoutMs",1000,600000);return r;
  }
  static string Quote(string value) { StringBuilder b=new StringBuilder("\"");int slash=0;foreach(char c in value){if(c=='\\'){slash++;continue;}if(c=='"'){b.Append('\\',slash*2+1).Append(c);slash=0;continue;}b.Append('\\',slash).Append(c);slash=0;}return b.Append('\\',slash*2).Append('"').ToString(); }
  static IntPtr EnvironmentBlock(Dictionary<string,string> source) { List<string> names=new List<string>(source.Keys);names.Sort(StringComparer.OrdinalIgnoreCase);StringBuilder b=new StringBuilder();foreach(string n in names)b.Append(n).Append('=').Append(source[n]).Append('\0');b.Append('\0');return Marshal.StringToHGlobalUni(b.ToString()); }
  static string JobName(Policy p) { return "Local\\opendots-builtin-resources-"+p.name.Substring(17); }
  static bool Empty(IntPtr job) { ACCOUNTING a;Win(QueryInformationJobObject(job,1,out a,Marshal.SizeOf(typeof(ACCOUNTING)),IntPtr.Zero),"cannot inspect resource Job");return a.active==0; }
  static int Cleanup(Policy p) { IntPtr job=OpenJobObjectW(4,false,JobName(p));if(job==IntPtr.Zero)Require(Marshal.GetLastWin32Error()==2,"resource Job recovery unavailable");else try{Require(Empty(job),"resource Job still has live processes");}finally{CloseHandle(job);}Console.Out.WriteLine("ODSANDBOX1 cleaned "+p.hash);return 0; }
  static int Run(Policy p) {
    IntPtr job=IntPtr.Zero,attrs=IntPtr.Zero,env=IntPtr.Zero,jobs=IntPtr.Zero,handles=IntPtr.Zero;PROCINFO process=new PROCINFO();List<IntPtr> std=new List<IntPtr>();bool assigned=false;int exit=200;
    try {
      job=CreateJobObjectW(IntPtr.Zero,JobName(p));Win(job!=IntPtr.Zero,"resource Job unavailable");if(Marshal.GetLastWin32Error()==183){CloseHandle(job);job=IntPtr.Zero;throw new InvalidOperationException("resource Job already exists");}EXT_LIMIT l=new EXT_LIMIT();l.basic.flags=0x2000|8|0x100|0x200;l.basic.activeLimit=(uint)p.processes;l.processMemory=new UIntPtr((ulong)p.memory);l.jobMemory=new UIntPtr((ulong)p.memory);Win(SetInformationJobObject(job,9,ref l,Marshal.SizeOf(typeof(EXT_LIMIT))),"memory/process limits unavailable");CPU_LIMIT cpu=new CPU_LIMIT();cpu.flags=1|4;cpu.rate=(uint)(p.cpu*100);Win(SetInformationJobObject(job,15,ref cpu,Marshal.SizeOf(typeof(CPU_LIMIT))),"CPU hard cap unavailable");
      IntPtr size=IntPtr.Zero;InitializeProcThreadAttributeList(IntPtr.Zero,2,0,ref size);Require(size.ToInt64()>0,"attribute list unavailable");attrs=Marshal.AllocHGlobal(size);Win(InitializeProcThreadAttributeList(attrs,2,0,ref size),"attribute list initialization failed");jobs=Marshal.AllocHGlobal(IntPtr.Size);Marshal.WriteIntPtr(jobs,job);Win(UpdateProcThreadAttribute(attrs,0,new IntPtr(0x2000d),jobs,new IntPtr(IntPtr.Size),IntPtr.Zero,IntPtr.Zero),"atomic Job assignment unavailable");handles=Marshal.AllocHGlobal(IntPtr.Size*3);for(int i=0;i<3;i++){IntPtr h,source=GetStdHandle(-10-i);Require(source!=IntPtr.Zero&&source!=INVALID_HANDLE,"standard handle missing");Win(DuplicateHandle(GetCurrentProcess(),source,GetCurrentProcess(),out h,0,true,2),"standard handle duplication failed");std.Add(h);Marshal.WriteIntPtr(handles,i*IntPtr.Size,h);}Win(UpdateProcThreadAttribute(attrs,0,new IntPtr(0x20002),handles,new IntPtr(IntPtr.Size*3),IntPtr.Zero,IntPtr.Zero),"explicit inherited handles unavailable");
      STARTUPINFOEX startup=new STARTUPINFOEX();startup.si.cb=Marshal.SizeOf(typeof(STARTUPINFOEX));startup.si.flags=0x100;startup.si.hIn=std[0];startup.si.hOut=std[1];startup.si.hErr=std[2];startup.attr=attrs;StringBuilder cmd=new StringBuilder(Quote(p.executable));foreach(string a in new string[]{"--no-warnings",p.broker,"--policy",p.file,p.hash})cmd.Append(' ').Append(Quote(a));Require(cmd.Length<32767,"broker command line too long");env=EnvironmentBlock(p.env);
      Win(CreateProcessW(p.executable,cmd,IntPtr.Zero,IntPtr.Zero,true,4|0x400|0x80000|0x08000000,env,p.tmp,ref startup,out process),"trusted broker creation failed");bool member;Win(IsProcessInJob(process.process,job,out member),"resource membership check failed");Require(member,"atomic resource Job missing");assigned=true;Win(ResumeThread(process.thread)!=0xffffffff,"broker resume failed");CloseHandle(process.thread);process.thread=IntPtr.Zero;uint wait=WaitForSingleObject(process.process,(uint)p.timeout);Require(wait==0||wait==0x102,"broker wait failed");if(wait==0x102){exit=124;Console.Error.WriteLine("ODSANDBOX1 timeout "+p.hash);}else{uint code;Win(GetExitCodeProcess(process.process,out code),"broker status unavailable");exit=unchecked((int)code);}
    } finally {
      Exception failure=null;try{if(process.process!=IntPtr.Zero&&!assigned){Win(TerminateProcess(process.process,1),"suspended broker termination failed");Require(WaitForSingleObject(process.process,15000)==0,"suspended broker still alive");}if(job!=IntPtr.Zero){Win(TerminateJobObject(job,1),"resource termination failed");Stopwatch timer=Stopwatch.StartNew();while(!Empty(job)&&timer.ElapsedMilliseconds<15000)Thread.Sleep(20);Require(Empty(job),"resource tree remains alive");}}catch(Exception e){failure=e;}finally{if(process.thread!=IntPtr.Zero)CloseHandle(process.thread);if(process.process!=IntPtr.Zero)CloseHandle(process.process);if(job!=IntPtr.Zero)CloseHandle(job);foreach(IntPtr h in std)CloseHandle(h);if(attrs!=IntPtr.Zero){DeleteProcThreadAttributeList(attrs);Marshal.FreeHGlobal(attrs);}if(jobs!=IntPtr.Zero)Marshal.FreeHGlobal(jobs);if(handles!=IntPtr.Zero)Marshal.FreeHGlobal(handles);if(env!=IntPtr.Zero)Marshal.FreeHGlobal(env);}if(failure!=null)throw new InvalidOperationException("resource cleanup failed",failure);
    }
    Console.Error.WriteLine("ODSANDBOX1 cleaned "+p.hash);Console.Error.Flush();return exit;
  }
  public static int Main(string[] args) {
    try{if(args.Length==1&&args[0]=="--version"){Console.WriteLine("ODSANDBOX "+VERSION);return 0;}Require(args.Length==3&&(args[0]=="run"||args[0]=="cleanup"),"usage: od-sandbox run|cleanup policy sha256");Policy p=ReadPolicy(args[1],args[2]);return args[0]=="run"?Run(p):Cleanup(p);}
    catch(Exception e){Win32Exception win=e as Win32Exception;Console.Error.WriteLine("ODSANDBOX1 error native-resource-"+e.GetType().Name+(win==null?"":"-"+win.NativeErrorCode));Console.Error.Flush();return 200;}
    finally{foreach(FileStream s in streams)s.Dispose();foreach(IntPtr h in locks)CloseHandle(h);}
  }
}
`;
