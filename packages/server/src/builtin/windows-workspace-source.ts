// SPDX-License-Identifier: GPL-3.0-or-later
// Fixed trusted-side workspace helper. Requests never become executable source.
export const WINDOWS_WORKSPACE_CSHARP = String.raw`
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

public static class OpenDotsWindowsWorkspaceV1 {
  const uint BadAttributes=0x00441440, Directory=0x10, Sync=0x00100000, Read=0x20081, Modify=0x30183;
  const int MissingName=unchecked((int)0xc0000034), MissingPath=unchecked((int)0xc000003a);
  [StructLayout(LayoutKind.Sequential)] struct UnicodeString { public ushort Length,MaximumLength; public IntPtr Buffer; }
  [StructLayout(LayoutKind.Sequential)] struct ObjectAttributes { public int Length; public IntPtr RootDirectory,ObjectName; public uint Attributes; public IntPtr SecurityDescriptor,SecurityQualityOfService; }
  [StructLayout(LayoutKind.Sequential)] struct IoStatus { public IntPtr Status,Information; }
  [StructLayout(LayoutKind.Sequential)] struct Info { public uint Attributes,CreationLow,CreationHigh,AccessLow,AccessHigh,WriteLow,WriteHigh,Volume,SizeHigh,SizeLow,Links,IndexHigh,IndexLow; }
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern uint QueryDosDeviceW(string name,StringBuilder target,int size);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] static extern uint GetDriveTypeW(string root);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool GetVolumeInformationByHandleW(IntPtr handle,StringBuilder label,uint labelSize,out uint serial,out uint componentLength,out uint flags,StringBuilder filesystem,uint filesystemSize);
  [DllImport("ntdll.dll")] static extern int NtCreateFile(out IntPtr handle,uint access,ref ObjectAttributes attributes,out IoStatus status,IntPtr allocation,uint fileAttributes,uint share,uint disposition,uint options,IntPtr ea,uint eaLength);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetFileInformationByHandle(IntPtr handle,out Info info);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetFileInformationByHandleEx(IntPtr handle,int kind,IntPtr buffer,uint size);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetFileInformationByHandle(IntPtr handle,int kind,IntPtr buffer,uint size);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern uint GetFinalPathNameByHandleW(IntPtr handle,StringBuilder path,uint size,uint flags);
  [DllImport("kernel32.dll")] static extern uint GetFileType(IntPtr handle);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("advapi32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string value,uint version,out IntPtr descriptor,out uint size);
  [DllImport("advapi32.dll")] static extern uint GetSecurityInfo(IntPtr handle,int kind,uint information,out IntPtr owner,out IntPtr group,out IntPtr dacl,out IntPtr sacl,out IntPtr descriptor);
  [DllImport("advapi32.dll")] static extern uint GetSecurityDescriptorLength(IntPtr descriptor);
  [DllImport("advapi32.dll",SetLastError=true)] static extern bool GetSecurityDescriptorOwner(IntPtr descriptor,out IntPtr owner,out bool defaulted);
  [DllImport("advapi32.dll",SetLastError=true)] static extern bool GetSecurityDescriptorDacl(IntPtr descriptor,out bool present,out IntPtr dacl,out bool defaulted);
  [DllImport("advapi32.dll")] static extern uint SetSecurityInfo(IntPtr handle,int kind,uint information,IntPtr owner,IntPtr group,IntPtr dacl,IntPtr sacl);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr value);
  public sealed class Limits { public int maxEntries,maxDepth,maxFileBytes,maxTotalBytes; }
  public sealed class Entry { public string path,identity,sha256; public bool directory,denyWrite; }
  public sealed class Request { public string operation,sourceRoot,privateBase,privateBaseIdentity,sandboxRoot,controlDir,preset,sourceIdentity,sandboxIdentity,controlIdentity,hostAgentId,workspaceIdentity,tmpIdentity,outputIdentity,expectedOutput; public long hostGeneration; public bool cleanupPrivateBase; public string[] denyRead,denyWrite; public Entry[] baseline; public Limits limits; }
  public sealed class HostOwner { public int version; public string agentId; public long environmentGeneration; }
  sealed class Failure:Exception { public Failure(string message):base(message){} }
  sealed class Missing:Exception {}
  sealed class Node:IDisposable {
    public IntPtr Handle; public Info Information; public string Full;
    public bool IsDirectory { get { return (Information.Attributes&Directory)!=0; } }
    public string Identity { get { return Information.Volume.ToString("x8")+":"+Information.IndexHigh.ToString("x8")+Information.IndexLow.ToString("x8"); } }
    public void Dispose(){if(Handle!=IntPtr.Zero){CloseHandle(Handle);Handle=IntPtr.Zero;}}
  }
  sealed class Session:IDisposable {
    readonly Request r; readonly List<Node> pins=new List<Node>(); readonly Dictionary<string,string> volumes=new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase);
    readonly List<string> reads=new List<string>(),writes=new List<string>(); readonly List<Entry> manifest=new List<Entry>();
    readonly Dictionary<string,Node> opened=new Dictionary<string,Node>(StringComparer.OrdinalIgnoreCase); readonly Dictionary<string,Entry> expected=new Dictionary<string,Entry>(StringComparer.OrdinalIgnoreCase); readonly List<Node> createdDirs=new List<Node>(); int visited; long bytes;
    public Session(Request request){r=request;}
    public void Dispose(){for(int i=pins.Count-1;i>=0;--i)pins[i].Dispose();}
    static bool Inside(string child,string parent){return String.Equals(child,parent,StringComparison.OrdinalIgnoreCase)||child.StartsWith(parent.TrimEnd('\\')+"\\",StringComparison.OrdinalIgnoreCase);}
    static bool Segment(string value){return !String.IsNullOrEmpty(value)&&value!="."&&value!=".."&&!value.EndsWith(".")&&!value.EndsWith(" ")&&!Regex.IsMatch(value,@"[\x00-\x1f\\/:<>""|?*]|^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)(\.|$)",RegexOptions.IgnoreCase|RegexOptions.CultureInvariant);}
    static string[] Parts(string relative){string[] parts=relative.Split('/');foreach(string part in parts)if(!Segment(part))throw new Failure("Workspace contains an unsafe relative name");return parts;}
    string[] Parse(string raw,out string volume){
      if(String.IsNullOrEmpty(raw)||raw.Length>4096||!Regex.IsMatch(raw,@"^[A-Za-z]:[\\/]"))throw new Failure("Workspace requires an explicit local drive path");
      string normalized=raw.Replace('/','\\'),drive=normalized.Substring(0,2).ToUpperInvariant(),rest=normalized.Substring(3).TrimEnd('\\');
      string[] parts=rest.Length==0?new string[0]:rest.Split('\\');foreach(string part in parts)if(!Segment(part))throw new Failure("Workspace path has ambiguous or device components");
      if(!volumes.TryGetValue(drive,out volume)){StringBuilder mapped=new StringBuilder(4096);if(GetDriveTypeW(drive+"\\")!=3||QueryDosDeviceW(drive,mapped,mapped.Capacity)==0||!Regex.IsMatch(mapped.ToString(),@"^\\Device\\HarddiskVolume[0-9]+$"))throw new Failure("Workspace cannot use a network, SUBST or unconfirmed fixed volume");volume=mapped.ToString();volumes.Add(drive,volume);}return parts;
    }
    static string Final(IntPtr handle){StringBuilder b=new StringBuilder(32768);uint n=GetFinalPathNameByHandleW(handle,b,(uint)b.Capacity,2);if(n==0||n>=b.Capacity)throw new Failure("Cannot confirm workspace handle path");return b.ToString().TrimEnd('\\');}
    Node Open(IntPtr parent,string name,string volume,bool? directory,uint access=Read,uint disposition=1,uint share=3,IntPtr descriptor=default(IntPtr)){
      if(pins.Count>20000)throw new Failure("Workspace exceeded its handle budget");
      IntPtr text=Marshal.StringToHGlobalUni(name),unicode=IntPtr.Zero,handle=IntPtr.Zero;
      try{
        UnicodeString us=new UnicodeString{Length=checked((ushort)(name.Length*2)),MaximumLength=checked((ushort)(name.Length*2+2)),Buffer=text};unicode=Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UnicodeString)));Marshal.StructureToPtr(us,unicode,false);
        ObjectAttributes oa=new ObjectAttributes{Length=Marshal.SizeOf(typeof(ObjectAttributes)),RootDirectory=parent,ObjectName=unicode,Attributes=0x1040,SecurityDescriptor=descriptor};IoStatus io;
        // FILE_DIRECTORY_FILE cannot be combined with OPEN_NO_RECALL. Creating
        // a fresh name is exclusive; retained parent + OBJ_DONT_REPARSE still
        // prevent traversal and an existing entry is never opened by CREATE.
        uint options=disposition==2&&directory==true?0x21u:0x600020u;
        int status=NtCreateFile(out handle,Sync|access,ref oa,out io,IntPtr.Zero,directory==true?Directory:0,share,disposition,options,IntPtr.Zero,0);
        if(status==MissingName||status==MissingPath)throw new Missing();if(status<0)throw new Failure("Cannot safely open workspace entry (NTSTATUS "+unchecked((uint)status).ToString("x8")+", operation "+disposition+", directory "+directory+", access "+access.ToString("x")+")");
        Info info;if(GetFileType(handle)!=1||!GetFileInformationByHandle(handle,out info)||(info.Attributes&BadAttributes)!=0||(directory.HasValue&&((info.Attributes&Directory)!=0)!=directory.Value)||((info.Attributes&Directory)==0&&info.Links!=1))throw new Failure("Workspace refuses reparse, hard-linked, cloud or special entries");
        if((info.Attributes&Directory)!=0){IntPtr data=Marshal.AllocHGlobal(4);try{if(GetFileInformationByHandleEx(handle,23,data,4)){if((Marshal.ReadInt32(data)&1)!=0)throw new Failure("Case-sensitive workspace directories are not supported");}else if(Marshal.GetLastWin32Error()!=87)throw new Failure("Cannot verify workspace directory case rules");}finally{Marshal.FreeHGlobal(data);}}
        string full=Final(handle);if(!Inside(full,volume))throw new Failure("Workspace volume changed");
        Node result=new Node{Handle=handle,Information=info,Full=full};handle=IntPtr.Zero;return result;
      }finally{if(handle!=IntPtr.Zero&&handle!=new IntPtr(-1))CloseHandle(handle);if(unicode!=IntPtr.Zero)Marshal.FreeHGlobal(unicode);Marshal.FreeHGlobal(text);}
    }
    Node Pin(string raw,uint finalAccess=Read){string volume;string[] parts=Parse(raw,out volume);Node current=Open(IntPtr.Zero,volume+"\\",volume,true,parts.Length==0?finalAccess:Read);pins.Add(current);StringBuilder filesystem=new StringBuilder(64);uint serial,componentLength,flags;if(!GetVolumeInformationByHandleW(current.Handle,null,0,out serial,out componentLength,out flags,filesystem,(uint)filesystem.Capacity)||filesystem.ToString()!="NTFS"||(flags&8)==0)throw new Failure("Workspace requires a fixed NTFS volume with persistent ACLs");for(int i=0;i<parts.Length;++i){current=Open(current.Handle,parts[i],volume,true,i==parts.Length-1?finalAccess:Read);pins.Add(current);}return current;}
    string Alias(string raw){string volume;string[] parts=Parse(raw,out volume);Node current=Open(IntPtr.Zero,volume+"\\",volume,true);pins.Add(current);for(int i=0;i<parts.Length;++i){try{current=Open(current.Handle,parts[i],volume,i<parts.Length-1?(bool?)true:null,0x80);pins.Add(current);}catch(Missing){return current.Full+"\\"+String.Join("\\",parts,i,parts.Length-i);}}return current.Full;}
    static bool Excluded(string relative){foreach(string part in Parts(relative)){string p=part.ToLowerInvariant();if(p==".git"||p==".ssh"||p==".aws"||p==".azure"||p==".gnupg"||p==".npmrc"||p==".pypirc"||p==".netrc"||p=="_netrc"||p=="credentials"||p==".env"||p.StartsWith(".env.")||p.EndsWith(".key")||p.EndsWith(".pem"))return true;}return false;}
    bool Denied(string full,List<string> denied){foreach(string item in denied)if(Inside(full,item))return true;return false;}
    void Budget(int depth){if(++visited>r.limits.maxEntries||depth>r.limits.maxDepth)throw new Failure("Workspace exceeded entry or depth budget");}
    byte[] ReadBytes(Node node){ulong size=((ulong)node.Information.SizeHigh<<32)|node.Information.SizeLow;if(size>(ulong)r.limits.maxFileBytes||bytes+(long)size>r.limits.maxTotalBytes)throw new Failure("Workspace exceeded byte budget");byte[] data=new byte[(int)size];int offset=0;using(SafeFileHandle safe=new SafeFileHandle(node.Handle,false))using(FileStream stream=new FileStream(safe,FileAccess.Read,65536,false)){while(offset<data.Length){int n=stream.Read(data,offset,data.Length-offset);if(n==0)break;offset+=n;}if(stream.ReadByte()!=-1||offset!=data.Length)throw new Failure("Workspace file changed during read");}Info after;if(!GetFileInformationByHandle(node.Handle,out after)||after.Links!=1||after.SizeHigh!=node.Information.SizeHigh||after.SizeLow!=node.Information.SizeLow||after.WriteHigh!=node.Information.WriteHigh||after.WriteLow!=node.Information.WriteLow)throw new Failure("Workspace file changed during read");bytes+=data.Length;return data;}
    static string Hash(byte[] data){using(SHA256 hash=SHA256.Create())return BitConverter.ToString(hash.ComputeHash(data)).Replace("-","").ToLowerInvariant();}
    static void Store(Node node,byte[] data){using(SafeFileHandle safe=new SafeFileHandle(node.Handle,false))using(FileStream stream=new FileStream(safe,FileAccess.Write,65536,false)){stream.Position=0;stream.Write(data,0,data.Length);stream.SetLength(data.Length);stream.Flush(true);}}
    static void Owner(Node node,bool trustedBase=false){
      IntPtr owner,group,dacl,sacl,descriptor;uint result=GetSecurityInfo(node.Handle,1,trustedBase?5u:1u,out owner,out group,out dacl,out sacl,out descriptor);
      if(result!=0)throw new Failure("Cannot verify private workspace owner");
      try{
        SecurityIdentifier user=WindowsIdentity.GetCurrent().User,actual=new SecurityIdentifier(owner);
        if(!actual.Equals(user)&&(!trustedBase||actual.Value!="S-1-5-32-544"))throw new Failure("Private workspace owner differs from the platform user");
        if(!trustedBase)return;
        if(dacl==IntPtr.Zero)throw new Failure("Private workspace base has an unrestricted DACL");
        uint size=GetSecurityDescriptorLength(descriptor);if(size==0||size>65536)throw new Failure("Cannot verify private workspace base ACL");
        byte[] data=new byte[(int)size];Marshal.Copy(descriptor,data,0,data.Length);RawSecurityDescriptor security=new RawSecurityDescriptor(data,0);
        foreach(GenericAce ace in security.DiscretionaryAcl){
          if((ace.AceFlags&AceFlags.InheritOnly)!=0)continue;
          QualifiedAce entry=ace as QualifiedAce;if(entry==null)throw new Failure("Unconfirmed private workspace base ACL");
          if(entry.AceQualifier!=AceQualifier.AccessAllowed||(unchecked((uint)entry.AccessMask)&0x500d0156u)==0)continue;
          string sid=entry.SecurityIdentifier.Value;if(sid!=user.Value&&sid!="S-1-5-18"&&sid!="S-1-5-32-544")throw new Failure("Private workspace base grants untrusted write access");
        }
      }finally{LocalFree(descriptor);}
    }
    string Volume(Node node){int slash=node.Full.IndexOf('\\',8);return slash<0?node.Full:node.Full.Substring(0,slash);}
    void Each(Node directory,Action<string,bool> action){const int cap=65536;IntPtr b=Marshal.AllocHGlobal(cap);try{bool first=true;for(;;){if(!GetFileInformationByHandleEx(directory.Handle,first?11:10,b,cap)){if(Marshal.GetLastWin32Error()==18)return;throw new Failure("Cannot enumerate pinned workspace directory");}first=false;int off=0;for(;;){if(off<0||off>cap-104)throw new Failure("Invalid workspace directory record");IntPtr p=IntPtr.Add(b,off);uint next=unchecked((uint)Marshal.ReadInt32(p,0)),attributes=unchecked((uint)Marshal.ReadInt32(p,56));int len=Marshal.ReadInt32(p,60);if(len<0||(len&1)!=0||len>cap-off-104)throw new Failure("Invalid workspace name record");string name=Marshal.PtrToStringUni(IntPtr.Add(p,104),len/2);if(name!="."&&name!=".."){if(!Segment(name)||(attributes&BadAttributes)!=0)throw new Failure("Workspace contains a reparse, cloud or invalid entry");action(name,(attributes&Directory)!=0);}if(next==0)break;if(next<104||next>cap-off)throw new Failure("Invalid workspace enumeration offset");off+=checked((int)next);}}}finally{Marshal.FreeHGlobal(b);}}
    void Copy(Node source,Node destination,string prefix,int depth){Each(source,delegate(string name,bool directory){string relative=prefix+name;Budget(depth);if(Excluded(relative)||Denied(source.Full+"\\"+name,reads))return;using(Node child=Open(source.Handle,name,Volume(source),directory,Read,1,directory?3u:1u)){if(Denied(child.Full,reads))return;if(directory){using(Node target=Open(destination.Handle,name,Volume(destination),true,0x1f01ff,2)){manifest.Add(new Entry{path=relative,directory=true,identity=child.Identity,denyWrite=Denied(child.Full,writes)});Copy(child,target,relative+"/",depth+1);}}else{byte[] data=ReadBytes(child);using(Node target=Open(destination.Handle,name,Volume(destination),false,Modify,2)){Store(target,data);}manifest.Add(new Entry{path=relative,identity=child.Identity,sha256=Hash(data),denyWrite=Denied(child.Full,writes)});}}});}
    IntPtr Descriptor(){string sid=WindowsIdentity.GetCurrent().User.Value;IntPtr descriptor;uint size;if(!ConvertStringSecurityDescriptorToSecurityDescriptorW("O:"+sid+"D:P(A;OICI;FA;;;"+sid+")(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)",1,out descriptor,out size))throw new Failure("Cannot create private workspace security descriptor");return descriptor;}
    public object SecureBase(){
      Node temporary=Pin(r.privateBase,0xe0081);IntPtr owner,group,dacl,sacl,security;uint result=GetSecurityInfo(temporary.Handle,1,1,out owner,out group,out dacl,out sacl,out security);if(result!=0)throw new Failure("Cannot verify current-agent temporary owner");try{string sid=new SecurityIdentifier(owner).Value;if(sid!=WindowsIdentity.GetCurrent().User.Value&&sid!="S-1-5-32-544")throw new Failure("Current-agent temporary directory has an unexpected owner");}finally{LocalFree(security);}
      IntPtr descriptor=Descriptor();try{bool ignored,present;if(!GetSecurityDescriptorOwner(descriptor,out owner,out ignored)||!GetSecurityDescriptorDacl(descriptor,out present,out dacl,out ignored)||!present||SetSecurityInfo(temporary.Handle,1,0x80000005u,owner,IntPtr.Zero,dacl,IntPtr.Zero)!=0)throw new Failure("Cannot secure current-agent temporary directory");Owner(temporary,true);Node child;try{child=Open(temporary.Handle,"sandbox-private",Volume(temporary),true);}catch(Missing){child=Open(temporary.Handle,"sandbox-private",Volume(temporary),true,0x1f01ff,2,3,descriptor);}pins.Add(child);Owner(child,true);return new{privateBase=Path.Combine(r.privateBase,"sandbox-private")};}finally{LocalFree(descriptor);}
    }
    void CheckBase(Node node){
      if(!String.IsNullOrEmpty(r.privateBaseIdentity)&&(!Regex.IsMatch(r.privateBaseIdentity,@"^[0-9a-f]{8}:[0-9a-f]{16}$")||node.Identity!=r.privateBaseIdentity))throw new Failure("Private workspace base identity changed");
      if(r.cleanupPrivateBase&&(String.IsNullOrEmpty(r.privateBaseIdentity)||!Regex.IsMatch(Path.GetFileName(r.privateBase),@"^w-[0-9a-f]{32}$")))throw new Failure("Temporary workspace base is not identity-bound");
      Owner(node,true);
    }
    string PrivateName(string full,bool control){
      string name=Path.GetFileName(full);bool valid=r.cleanupPrivateBase?name==(control?"c":"s"):Regex.IsMatch(name,control?@"^wsb-control-[0-9a-f]{32}$":@"^wsb-[0-9a-f]{32}$");
      if(!valid||!String.Equals(Path.GetDirectoryName(full).TrimEnd('\\'),r.privateBase.TrimEnd('\\'),StringComparison.OrdinalIgnoreCase))throw new Failure("Private workspace target is outside the assigned base");return name;
    }
    public object SecureTempBase(){
      Node parent=Pin(r.privateBase);string name="w-"+Guid.NewGuid().ToString("N"),full=Path.Combine(r.privateBase,name);
      if(Path.Combine(full,"s","tmp").Length>100)throw new Failure("Windows sandbox temporary path exceeds the 100-character budget");
      IntPtr descriptor=Descriptor();try{using(Node child=Open(parent.Handle,name,Volume(parent),true,0x1f01ff,2,3,descriptor)){Owner(child,true);return new{path=full,identity=child.Identity};}}finally{LocalFree(descriptor);}
    }
    public object CleanupTempBase(){
      if(!r.cleanupPrivateBase||String.IsNullOrEmpty(r.privateBaseIdentity)||!Regex.IsMatch(Path.GetFileName(r.privateBase),@"^w-[0-9a-f]{32}$"))throw new Failure("Temporary workspace base is not identity-bound");
      Node parent=Pin(Path.GetDirectoryName(r.privateBase));Node child;try{child=Open(parent.Handle,Path.GetFileName(r.privateBase),Volume(parent),true,0x30181);}catch(Missing){return new{removed=true};}
      using(child){CheckBase(child);bool empty=true;Each(child,delegate(string name,bool directory){empty=false;});if(!empty)throw new Failure("Temporary workspace base is not empty; retained");Delete(child);}return new{removed=true};
    }
    bool IsHost { get { return !String.IsNullOrEmpty(r.hostAgentId); } }
    bool PublishHostOutput { get { return IsHost&&r.preset!="read_only"; } }
    void CheckHostOwner(Node source){
      if(!IsHost)return;
      if(r.hostGeneration<1||r.hostAgentId.Length>128||Path.GetFileName(r.sourceRoot)!="env-"+r.hostGeneration.ToString(System.Globalization.CultureInfo.InvariantCulture))throw new Failure("Invalid computer task environment generation");
      Node marker=Open(source.Handle,"owner.json",Volume(source),false,Read,1,1);pins.Add(marker);
      if(marker.Information.SizeHigh!=0||marker.Information.SizeLow>4096)throw new Failure("Invalid computer task owner marker");
      HostOwner value=new JavaScriptSerializer{MaxJsonLength=4096,RecursionLimit=4}.Deserialize<HostOwner>(Encoding.UTF8.GetString(ReadBytes(marker)));
      if(value==null||value.version!=1||value.agentId!=r.hostAgentId||value.environmentGeneration!=r.hostGeneration)throw new Failure("Computer task environment owner or generation changed");
    }
    void CopyHostChild(Node source,string name,Node stage){
      using(Node actual=Open(source.Handle,name,Volume(source),true)){
        if(Denied(actual.Full,reads)||Denied(actual.Full,writes))throw new Failure("Computer task source directory is protected");
        Budget(1);manifest.Add(new Entry{path=name,directory=true,identity=actual.Identity});
        Copy(actual,stage,name+"/",2);
      }
    }
    void CheckPrivateIdentity(Node node,string expected){
      if(String.IsNullOrEmpty(expected)||node.Identity!=expected)throw new Failure("Private computer task directory identity changed");
    }
    public object Prepare(){
      Node source=Pin(r.sourceRoot),parent=Pin(r.privateBase);CheckBase(parent);if(Inside(parent.Full,source.Full)||Inside(source.Full,parent.Full))throw new Failure("Private workspace and source root must not overlap");
      CheckHostOwner(source);
      foreach(string value in r.denyRead??new string[0])reads.Add(Alias(value));foreach(string value in r.denyWrite??new string[0])writes.Add(Alias(value));if(Denied(source.Full,reads)||Denied(source.Full,writes))throw new Failure("Source root is protected");
      IntPtr descriptor=Descriptor();Node sandbox=null,control=null;try{
        string name=r.cleanupPrivateBase?"s":"wsb-"+Guid.NewGuid().ToString("N"),controlName=r.cleanupPrivateBase?"c":"wsb-control-"+Guid.NewGuid().ToString("N");
        sandbox=Open(parent.Handle,name,Volume(parent),true,0x1f01ff,2,3,descriptor);pins.Add(sandbox);Owner(sandbox);control=Open(parent.Handle,controlName,Volume(parent),true,0x1f01ff,2,3,descriptor);pins.Add(control);Owner(control);
        string workspaceIdentity=null,tmpIdentity=null,outputIdentity=null;
        using(Node workspace=Open(sandbox.Handle,"workspace",Volume(sandbox),true,0x1f01ff,2))using(Node tmp=Open(sandbox.Handle,"tmp",Volume(sandbox),true,0x1f01ff,2))using(Node runtime=Open(sandbox.Handle,"runtime",Volume(sandbox),true,0x1f01ff,2)){
          if(IsHost){
            CopyHostChild(source,"work",workspace);
            using(Node output=Open(tmp.Handle,"output",Volume(tmp),true,0x1f01ff,2)){
              if(PublishHostOutput)CopyHostChild(source,"output",output);
              outputIdentity=output.Identity;
            }
            workspaceIdentity=workspace.Identity;tmpIdentity=tmp.Identity;
          }else Copy(source,workspace,"",1);
        }
        string sandboxPath=Path.Combine(r.privateBase,name),controlPath=Path.Combine(r.privateBase,controlName);
        return new{sandboxRoot=sandboxPath,controlDir=controlPath,sourceIdentity=source.Identity,sandboxIdentity=sandbox.Identity,controlIdentity=control.Identity,workspaceIdentity=workspaceIdentity,tmpIdentity=tmpIdentity,outputIdentity=outputIdentity,baseline=manifest};
      }catch{visited=0;foreach(Node created in new Node[]{sandbox,control})if(created!=null)try{Remove(created,1);Delete(created);}catch{}throw;}finally{LocalFree(descriptor);}
    }
    void Scan(Node directory,string prefix,int depth){Each(directory,delegate(string name,bool isDirectory){string relative=prefix+name;Budget(depth);if(!IsHost&&(relative==".git"||relative.StartsWith(".git/",StringComparison.OrdinalIgnoreCase)))return;if(Excluded(relative))throw new Failure("Sandbox produced an excluded credential or control path");Node child=Open(directory.Handle,name,Volume(directory),isDirectory,Read,1,isDirectory?3u:1u);pins.Add(child);opened.Add(relative,child);if(isDirectory)Scan(child,relative+"/",depth+1);});}
    Node SourceParent(Node source,string relative,Dictionary<string,Node> dirs,bool create){string[] parts=Parts(relative);Node current=source;string prefix="";for(int i=0;i<parts.Length-1;++i){prefix+=parts[i];Node child;if(!dirs.TryGetValue(prefix,out child)){bool created=false;try{child=Open(current.Handle,parts[i],Volume(current),true);}catch(Missing){if(!create)throw;child=Open(current.Handle,parts[i],Volume(current),true,0x1f01ff,2);created=true;createdDirs.Add(child);}pins.Add(child);dirs.Add(prefix,child);Entry original;if(!created&&(!expected.TryGetValue(prefix,out original)||!original.directory||original.identity!=child.Identity))throw new Failure("Original workspace directory changed concurrently");}current=child;prefix+="/";}return current;}
    sealed class Change { public string Relative; public Node Target; public byte[] Before,After; public bool Created; }
    long ControlUsage(Node directory,int depth,ref int count){int seen=count;long total=0;Each(directory,delegate(string name,bool isDirectory){if(++seen>r.limits.maxEntries||depth>r.limits.maxDepth)throw new Failure("Workspace recovery journals exceeded entry budget");using(Node child=Open(directory.Handle,name,Volume(directory),isDirectory,isDirectory?0x81u:0x80u)){if(isDirectory)total+=ControlUsage(child,depth+1,ref seen);else{ulong size=((ulong)child.Information.SizeHigh<<32)|child.Information.SizeLow;if(size>(ulong)r.limits.maxTotalBytes)throw new Failure("Workspace recovery journals exceeded byte budget");total+=(long)size;}if(total>r.limits.maxTotalBytes)throw new Failure("Workspace recovery journals exceeded byte budget");}});count=seen;return total;}
    public object Reconcile(){
      Node baseNode=Pin(r.privateBase);CheckBase(baseNode);PrivateName(r.sandboxRoot,false);PrivateName(r.controlDir,true);
      Node source=Pin(r.sourceRoot),sandbox=Pin(r.sandboxRoot),control=Pin(r.controlDir);Owner(sandbox);Owner(control);if(source.Identity!=r.sourceIdentity||sandbox.Identity!=r.sandboxIdentity||control.Identity!=r.controlIdentity||Inside(control.Full,sandbox.Full))throw new Failure("Private workspace identity changed");
      CheckHostOwner(source);
      Node workspace=Open(sandbox.Handle,"workspace",Volume(sandbox),true);pins.Add(workspace);
      if(IsHost){
        CheckPrivateIdentity(workspace,r.workspaceIdentity);
        Node tmp=Open(sandbox.Handle,"tmp",Volume(sandbox),true);pins.Add(tmp);CheckPrivateIdentity(tmp,r.tmpIdentity);
        Node output=Open(tmp.Handle,"output",Volume(tmp),true);pins.Add(output);CheckPrivateIdentity(output,r.outputIdentity);
        Budget(1);opened.Add("work",workspace);Scan(workspace,"work/",2);
        if(PublishHostOutput){Budget(1);opened.Add("output",output);Scan(output,"output/",2);}
      }else Scan(workspace,"",1);
      Dictionary<string,Entry> baseline=expected;foreach(Entry entry in r.baseline??new Entry[0]){Parts(entry.path);if(Excluded(entry.path)||baseline.ContainsKey(entry.path))throw new Failure("Invalid workspace baseline");baseline.Add(entry.path,entry);Node staged;if(!opened.TryGetValue(entry.path,out staged))throw new Failure("Workspace deletion is not supported; private changes were retained");if(entry.directory!=staged.IsDirectory)throw new Failure("Workspace entry changed its file type");}
      foreach(string value in r.denyRead??new string[0])reads.Add(Alias(value));foreach(string value in r.denyWrite??new string[0])writes.Add(Alias(value));
      Dictionary<string,Node> sourceDirs=new Dictionary<string,Node>(StringComparer.OrdinalIgnoreCase);List<Change> changes=new List<Change>();List<string> newDirs=new List<string>();int unchanged=0;
      if(IsHost){
        // Both destinations are pinned and identity-checked before any journal or write.
        SourceParent(source,"work/placeholder",sourceDirs,false);
        if(PublishHostOutput)SourceParent(source,"output/placeholder",sourceDirs,false);
      }
      foreach(KeyValuePair<string,Node> item in opened)if(item.Value.IsDirectory&&!baseline.ContainsKey(item.Key)){if(r.preset=="read_only")throw new Failure("Read-only workspace was modified");if(Denied(source.Full+"\\"+item.Key.Replace('/','\\'),reads)||Denied(source.Full+"\\"+item.Key.Replace('/','\\'),writes))throw new Failure("Sandbox change targets a protected path");try{SourceParent(source,item.Key+"/placeholder",sourceDirs,false);}catch(Missing){}newDirs.Add(item.Key);}
      // Preflight every path and retain exclusive source handles before any writes.
      foreach(KeyValuePair<string,Node> item in opened){if(item.Value.IsDirectory)continue;byte[] data=ReadBytes(item.Value);string hash=Hash(data);Entry previous;if(baseline.TryGetValue(item.Key,out previous)&&previous.sha256==hash){++unchanged;continue;}if(r.preset=="read_only")throw new Failure("Read-only workspace was modified");if((previous!=null&&previous.denyWrite)||Denied(source.Full+"\\"+item.Key.Replace('/','\\'),reads)||Denied(source.Full+"\\"+item.Key.Replace('/','\\'),writes))throw new Failure("Sandbox change targets a protected path");
        Node parent;try{parent=SourceParent(source,item.Key,sourceDirs,false);}catch(Missing){if(previous!=null)throw new Failure("Original workspace parent disappeared");changes.Add(new Change{Relative=item.Key,After=data,Created=true});continue;}
        Node target=null;try{target=Open(parent.Handle,Parts(item.Key)[Parts(item.Key).Length-1],Volume(parent),false,Modify,1,0);}catch(Missing){if(previous!=null)throw new Failure("Original workspace file disappeared");}
        if(target!=null){pins.Add(target);if(previous==null)throw new Failure("A new workspace target was concurrently created");byte[] old=ReadBytes(target);if(target.Identity!=previous.identity||Hash(old)!=previous.sha256)throw new Failure("Original workspace changed concurrently; private changes were retained");changes.Add(new Change{Relative=item.Key,Target=target,Before=old,After=data});}else changes.Add(new Change{Relative=item.Key,After=data,Created=true});
      }
      // Journal is host-only and durable before touching source files. A failed or
      // interrupted transaction is never labelled committed or silently recovered.
      if(r.expectedOutput!=null&&(!PublishHostOutput||!Regex.IsMatch(r.expectedOutput,@"^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.log$")||!changes.Exists(c=>c.Created&&c.Relative=="output/"+r.expectedOutput)))throw new Failure("The expected computer task result was not produced; nothing was published");
      if(changes.Count==0&&newDirs.Count==0)return new{written=new string[0],unchanged=unchanged,baseline=new List<Entry>(baseline.Values),journal=(string)null};
      List<object> records=new List<object>();long backupBytes=0;int backups=0;for(int i=0;i<changes.Count;++i){Change c=changes[i];if(c.Before!=null){backupBytes+=c.Before.Length;++backups;}records.Add(new{path=c.Relative,identity=c.Target==null?null:c.Target.Identity,created=c.Created,before=c.Before==null?null:Hash(c.Before),after=Hash(c.After)});}
      foreach(string directory in newDirs)records.Add(new{path=directory,created=true,directory=true});
      JavaScriptSerializer serializer=new JavaScriptSerializer{MaxJsonLength=33554432};byte[] pending=Encoding.UTF8.GetBytes(serializer.Serialize(records));int controlEntries=0;long used=ControlUsage(control,1,ref controlEntries);if(pending.Length>r.limits.maxFileBytes||used+backupBytes+pending.Length+1>r.limits.maxTotalBytes||controlEntries+backups+3>r.limits.maxEntries)throw new Failure("Workspace recovery journals exceeded cumulative budget");
      string journalId="writeback-"+Guid.NewGuid().ToString("N");Node journal=Open(control.Handle,journalId,Volume(control),true,0x1f01ff,2);pins.Add(journal);
      for(int i=0;i<changes.Count;++i)if(changes[i].Before!=null)using(Node backup=Open(journal.Handle,i.ToString()+".before",Volume(journal),false,Modify,2)){Store(backup,changes[i].Before);}
      using(Node record=Open(journal.Handle,"pending.json",Volume(journal),false,Modify,2)){Store(record,pending);}
      List<Change> applied=new List<Change>();try{
        foreach(string directory in newDirs)SourceParent(source,directory+"/placeholder",sourceDirs,true);
        foreach(Change c in changes){if(c.Target==null){Node parent=SourceParent(source,c.Relative,sourceDirs,true);string[] parts=Parts(c.Relative);c.Target=Open(parent.Handle,parts[parts.Length-1],Volume(parent),false,Modify,2,0);pins.Add(c.Target);}applied.Add(c);Store(c.Target,c.After);}
        using(Node marker=Open(journal.Handle,"committed",Volume(journal),false,Modify,2)){Store(marker,new byte[]{1});}
      }catch{bool rollback=true;for(int i=applied.Count-1;i>=0;--i){try{Change c=applied[i];if(c.Before!=null)Store(c.Target,c.Before);else{Delete(c.Target);c.Target.Dispose();}}catch{rollback=false;}}for(int i=createdDirs.Count-1;i>=0;--i)try{Delete(createdDirs[i]);createdDirs[i].Dispose();}catch{rollback=false;}throw new Failure(rollback?"Workspace writeback failed and was rolled back; private changes were retained":"Workspace writeback failed; host-only journal requires recovery");}
      List<string> written=new List<string>(newDirs);foreach(Change c in changes){written.Add(c.Relative);Entry e;Node actual=c.Target;Info info;if(!GetFileInformationByHandle(actual.Handle,out info))throw new Failure("Cannot refresh committed workspace baseline");actual.Information=info;if(baseline.TryGetValue(c.Relative,out e)){e.identity=actual.Identity;e.sha256=Hash(c.After);}else{e=new Entry{path=c.Relative,identity=actual.Identity,sha256=Hash(c.After)};baseline.Add(c.Relative,e);}}
      // Directory identities are recorded after creation for subsequent generations.
      foreach(string directory in newDirs){Node parent=sourceDirs[directory];baseline.Add(directory,new Entry{path=directory,directory=true,identity=parent.Identity});}
      return new{written=written,unchanged=unchanged,baseline=new List<Entry>(baseline.Values),journal=Path.Combine(r.controlDir,journalId)};
    }
    static void Delete(Node node){if((node.Information.Attributes&1)!=0){IntPtr basic=Marshal.AllocHGlobal(40);try{for(int i=0;i<40;i+=4)Marshal.WriteInt32(basic,i,0);Marshal.WriteInt32(basic,32,unchecked((int)(node.Information.Attributes&~1u)));if(!SetFileInformationByHandle(node.Handle,0,basic,40))throw new Failure("Cannot clear private workspace read-only attribute");}finally{Marshal.FreeHGlobal(basic);}}IntPtr data=Marshal.AllocHGlobal(4);try{Marshal.WriteInt32(data,1);if(!SetFileInformationByHandle(node.Handle,4,data,4))throw new Failure("Cannot remove private workspace entry");}finally{Marshal.FreeHGlobal(data);}}
    void Remove(Node directory,int depth){Each(directory,delegate(string name,bool isDirectory){if(++visited>100000||depth>96)throw new Failure("Private workspace cleanup exceeded its bounded traversal budget");using(Node child=Open(directory.Handle,name,Volume(directory),isDirectory,isDirectory?0x10181u:0x10180u,1,3)){if(isDirectory)Remove(child,depth+1);Delete(child);}});}
    public object Cleanup(){Node parent=Pin(r.privateBase,r.cleanupPrivateBase?0x30181u:Read);CheckBase(parent);foreach(string[] item in new string[][]{new string[]{r.sandboxRoot,r.sandboxIdentity},new string[]{r.controlDir,r.controlIdentity}}){string name=PrivateName(item[0],item[0]==r.controlDir);using(Node node=Open(parent.Handle,name,Volume(parent),true,0x30181)){Owner(node);if(node.Identity!=item[1])throw new Failure("Cleanup target identity changed");Remove(node,1);Delete(node);}}if(r.cleanupPrivateBase){bool empty=true;Each(parent,delegate(string name,bool directory){empty=false;});if(!empty)throw new Failure("Temporary workspace base is not empty; retained");Delete(parent);}return new{removed=true};}
    public object Run(){if(r.limits==null||r.limits.maxEntries<1||r.limits.maxEntries>10000||r.limits.maxDepth<1||r.limits.maxDepth>64||r.limits.maxFileBytes<1||r.limits.maxFileBytes>16777216||r.limits.maxTotalBytes<1||r.limits.maxTotalBytes>268435456)throw new Failure("Workspace budgets are invalid");if(r.operation=="secureBase")return SecureBase();if(r.operation=="secureTempBase")return SecureTempBase();if(r.operation=="cleanupTempBase")return CleanupTempBase();if(r.operation=="prepare")return Prepare();if(r.operation=="reconcile")return Reconcile();if(r.operation=="cleanup")return Cleanup();throw new Failure("Unknown workspace operation");}
  }
  public static string Run(string json){JavaScriptSerializer serializer=new JavaScriptSerializer{MaxJsonLength=33554432,RecursionLimit=96};try{if(json.Length>16777216)throw new Failure("Workspace request exceeds budget");Request request=serializer.Deserialize<Request>(json);if(request==null)throw new Failure("Invalid workspace request");using(Session session=new Session(request))return serializer.Serialize(new{ok=true,result=session.Run()});}catch(Failure e){return serializer.Serialize(new{ok=false,reason=e.Message});}catch{return serializer.Serialize(new{ok=false,reason="Cannot safely prepare or reconcile Windows workspace"});}}
}
`;
