using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Management;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;
using Microsoft.Win32;

// Shared by the setup UI and the temporary uninstall worker. All destructive
// paths are computed here; shortcuts and junctions never expand the scope.
public static class BasaltLifecycle {
  public const string Marker = ".basalt-install.json";
  static BasaltLifecycle(){AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling",false);AppContext.SetSwitch("Switch.System.IO.BlockLongPaths",false);}
  static readonly StringComparison PathComparison = StringComparison.OrdinalIgnoreCase;
  public static string Full(string path) { return Path.GetFullPath(path).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar); }
  public static bool Same(string left,string right) { return String.Equals(Full(left),Full(right),PathComparison); }
  public static bool Under(string path,string root) { return Full(path).StartsWith(Full(root)+Path.DirectorySeparatorChar,PathComparison); }
  public static string CheckInstallRoot(string path) {
    string root=Full(path);
    if(root.Length==0 || Same(root,Path.GetPathRoot(root)) || root.IndexOfAny(new[]{'"','\r','\n','\0'})>=0)throw new IOException("请选择独立的软件安装目录。");
    foreach(var folder in new[]{Environment.SpecialFolder.UserProfile,Environment.SpecialFolder.ApplicationData,Environment.SpecialFolder.LocalApplicationData,Environment.SpecialFolder.DesktopDirectory,Environment.SpecialFolder.MyDocuments,Environment.SpecialFolder.ProgramFiles,Environment.SpecialFolder.ProgramFilesX86,Environment.SpecialFolder.Windows,Environment.SpecialFolder.System}){
      string reserved=Environment.GetFolderPath(folder);
      if(!String.IsNullOrEmpty(reserved) && Same(root,reserved))throw new IOException("不能将系统目录或个人文件夹整体用作安装目录。");
    }
    string windows=Environment.GetFolderPath(Environment.SpecialFolder.Windows);
    if(!String.IsNullOrEmpty(windows) && Under(root,windows))throw new IOException("不能安装到 Windows 系统目录。");
    if(File.Exists(Path.Combine(root,"AGENTS.md")) && Directory.Exists(Path.Combine(root,"host","src")))throw new IOException("请选择源码目录以外的独立安装文件夹。");
    if(File.Exists(Path.Combine(root,"work","project","AGENTS.md")) && File.Exists(Path.Combine(root,"work","project","host","package.json")))throw new IOException("此目录包含源码与发布文件，请使用其下的 Basalt 子目录安装。");
    foreach(string profile in ProfileDirectories())if(Same(root,profile)||Under(root,profile))throw new IOException("请选择聊天与缓存目录以外的独立软件安装位置。");
    for(string current=root;!String.IsNullOrEmpty(current);current=Path.GetDirectoryName(current))
      if(Directory.Exists(current) && (File.GetAttributes(current)&FileAttributes.ReparsePoint)!=0)throw new IOException("安装目录不能经过目录链接，请选择实际磁盘路径。");
    return root;
  }
  public static void RegisterFiles(string root) {
    root=CheckInstallRoot(root);
    if(!File.Exists(Path.Combine(root,"BasaltLauncher.exe")))throw new IOException("未找到 Basalt 主程序，无法完成安装配置。");
    var record=new Dictionary<string,object>{{"product","Basalt"},{"schema",1},{"root",root},{"version","0.2.45"}};
    File.WriteAllText(Path.Combine(root,Marker),new JavaScriptSerializer().Serialize(record),new UTF8Encoding(false));
  }
  public static void ValidateInstalledRoot(string root) {
    root=CheckInstallRoot(root);
    string marker=Path.Combine(root,Marker);
    if(!File.Exists(marker) || new FileInfo(marker).Length>8192 || (File.GetAttributes(marker)&FileAttributes.ReparsePoint)!=0)throw new IOException("未找到有效的 Basalt 安装标记，已停止清理。");
    var record=new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(File.ReadAllText(marker,Encoding.UTF8));
    if(Convert.ToString(record["product"])!="Basalt" || Convert.ToInt32(record["schema"])!=1 || !Same(Convert.ToString(record["root"]),root))throw new IOException("Basalt 安装标记与目录不匹配，已停止清理。");
  }
  static object Invoke(object instance,string method,params object[] args) { return instance.GetType().InvokeMember(method,BindingFlags.InvokeMethod,null,instance,args); }
  static object Read(object instance,string property) { return instance.GetType().InvokeMember(property,BindingFlags.GetProperty,null,instance,null); }
  static void Write(object instance,string property,object value) { instance.GetType().InvokeMember(property,BindingFlags.SetProperty,null,instance,new[]{value}); }
  public static string ShortcutTarget(string path) {
    object shell=null,link=null;
    try { shell=Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell",true));link=Invoke(shell,"CreateShortcut",path);return Convert.ToString(Read(link,"TargetPath")); }
    finally { if(link!=null)Marshal.FinalReleaseComObject(link);if(shell!=null)Marshal.FinalReleaseComObject(shell); }
  }
  public static void SetShortcut(string root,string directory,bool enabled) {
    root=CheckInstallRoot(root);string file=Path.Combine(directory,"Basalt.lnk"),target=Path.Combine(root,"BasaltLauncher.exe");
    if(!enabled){if(File.Exists(file) && Same(ShortcutTarget(file),target))File.Delete(file);return;}
    if(!File.Exists(target))throw new IOException("未找到快捷方式指向的 Basalt 主程序。");
    Directory.CreateDirectory(directory);object shell=null,link=null;
    try {shell=Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell",true));link=Invoke(shell,"CreateShortcut",file);Write(link,"TargetPath",target);Write(link,"WorkingDirectory",root);Write(link,"IconLocation",target+",0");Write(link,"Description","打开 Basalt");Invoke(link,"Save");}
    finally {if(link!=null)Marshal.FinalReleaseComObject(link);if(shell!=null)Marshal.FinalReleaseComObject(shell);}
    if(!File.Exists(file) || !Same(ShortcutTarget(file),target))throw new IOException("快捷方式创建失败："+file);
  }
  public static void ConfigureShortcuts(string root,bool desktop,bool startMenu) {
    SetShortcut(root,Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),desktop);
    SetShortcut(root,Environment.GetFolderPath(Environment.SpecialFolder.Programs),startMenu);
  }
  public static string[] ProfileDirectories() {
    var paths=new List<string>();
    foreach(var folder in new[]{Environment.SpecialFolder.ApplicationData,Environment.SpecialFolder.LocalApplicationData}){
      string parent=Environment.GetFolderPath(folder);if(String.IsNullOrEmpty(parent))throw new IOException("无法确定当前用户的数据目录。");
      paths.Add(Path.Combine(parent,"BasaltLauncher"));paths.Add(Path.Combine(parent,"local.basalt.launcher"));
    }
    return paths.ToArray();
  }
  // Delete directory links themselves. Never enumerate their target contents.
  public static void RemoveTree(string path) {
    string full=Full(path);
    if(Same(full,Path.GetPathRoot(full)))throw new IOException("拒绝清理磁盘根目录。");
    RemoveNativeTree(full);
  }
  [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct FindData {
    public uint Attributes;public System.Runtime.InteropServices.ComTypes.FILETIME Creation,Access,Write;
    public uint SizeHigh,SizeLow,Reserved0,Reserved1;
    [MarshalAs(UnmanagedType.ByValTStr,SizeConst=260)]public string Name;
    [MarshalAs(UnmanagedType.ByValTStr,SizeConst=14)]public string Alternate;
  }
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]static extern uint GetFileAttributesW(string name);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]static extern bool SetFileAttributesW(string name,uint attributes);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]static extern bool DeleteFileW(string name);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]static extern bool RemoveDirectoryW(string name);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]static extern IntPtr FindFirstFileW(string pattern,out FindData data);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]static extern bool FindNextFileW(IntPtr handle,out FindData data);
  [DllImport("kernel32.dll",SetLastError=true)]static extern bool FindClose(IntPtr handle);
  static string Extended(string path){return path.StartsWith(@"\\",StringComparison.Ordinal)?@"\\?\UNC\"+path.Substring(2):@"\\?\"+path;}
  static IOException NativeError(string path,int error){return new IOException("清理失败："+path+"。"+new System.ComponentModel.Win32Exception(error).Message);}
  static void RemoveNativeTree(string path){
    // Explicit extended Unicode paths avoid legacy .NET/Win32 MAX_PATH limits,
    // including on systems where the global long-path policy is disabled.
    string native=Extended(path);uint attributes=GetFileAttributesW(native);
    if(attributes==UInt32.MaxValue){int error=Marshal.GetLastWin32Error();if(error==2||error==3)return;throw NativeError(path,error);}
    bool directory=(attributes&0x10)!=0;
    if(directory && (attributes&0x400)==0){
      FindData entry;IntPtr handle=FindFirstFileW(native+@"\*",out entry);
      if(handle!=new IntPtr(-1)){
        try{do{if(entry.Name!="."&&entry.Name!="..")RemoveNativeTree(path+@"\"+entry.Name);}while(FindNextFileW(handle,out entry));int error=Marshal.GetLastWin32Error();if(error!=18)throw NativeError(path,error);}
        finally{FindClose(handle);}
      }else{int error=Marshal.GetLastWin32Error();if(error!=2&&error!=18)throw NativeError(path,error);}
    }
    if((attributes&1)!=0&&!SetFileAttributesW(native,attributes&~1u))throw NativeError(path,Marshal.GetLastWin32Error());
    if(!(directory?RemoveDirectoryW(native):DeleteFileW(native)))throw NativeError(path,Marshal.GetLastWin32Error());
  }
  public static void RemoveOwnedShortcuts(string root,IEnumerable<string> directories) {
    foreach(string directory in directories){
      if(String.IsNullOrWhiteSpace(directory) || !Directory.Exists(directory))continue;
      foreach(string file in new[]{Path.Combine(directory,"Basalt.lnk"),Path.Combine(directory,"Basalt","Basalt.lnk")})
        if(File.Exists(file)){string target=ShortcutTarget(file);if(!String.IsNullOrWhiteSpace(target) && Under(target,root))File.Delete(file);}
      string group=Path.Combine(directory,"Basalt");if(Directory.Exists(group) && Directory.GetFileSystemEntries(group).Length==0)Directory.Delete(group);
    }
  }
  public static void CleanFiles(string root,IEnumerable<string> profiles,IEnumerable<string> shortcutDirectories,bool keepData) {
    root=Full(root);ValidateInstalledRoot(root);
    // No deletion starts until the entire requested profile scope is checked.
    var checkedProfiles=new List<string>();
    foreach(string path in profiles){string full=Full(path);string name=Path.GetFileName(full);if(name!="BasaltLauncher" && name!="local.basalt.launcher")throw new IOException("个人数据清理目录不属于 Basalt。");if(Same(full,root)||Under(root,full))throw new IOException("个人数据目录与安装目录冲突。");checkedProfiles.Add(full);}
    if(!keepData)foreach(string path in checkedProfiles)RemoveTree(path);
    RemoveOwnedShortcuts(root,shortcutDirectories);
    foreach(string entry in Directory.GetFileSystemEntries(root)){
      string name=Path.GetFileName(entry);
      if(String.Equals(name,"uninstall.exe",PathComparison)||String.Equals(name,Marker,PathComparison))continue;
      RemoveTree(entry);
    }
    foreach(string entry in Directory.GetFileSystemEntries(root))if(!String.Equals(Path.GetFileName(entry),"uninstall.exe",PathComparison)&&!String.Equals(Path.GetFileName(entry),Marker,PathComparison))throw new IOException("仍有文件被占用："+entry);
    // Leave this marker until every installed file was removed successfully, so
    // a locked-file error can be retried without losing ownership verification.
  }
  public static void StopOwnProcesses(string root) {
    int self=Process.GetCurrentProcess().Id;var owned=new HashSet<int>();var preserved=new HashSet<int>{self};
    foreach(var process in Process.GetProcesses())using(process){
      try {if(process.Id==self)continue;var module=process.MainModule;if(module==null)continue;string image=module.FileName;if(String.IsNullOrWhiteSpace(image))continue;if(Same(image,Path.Combine(root,"uninstall.exe"))){preserved.Add(process.Id);continue;}if(Under(image,root))owned.Add(process.Id);}
      catch(System.ComponentModel.Win32Exception){/* A process outside our accessible scope. File removal still fails if it holds our files. */}
      catch(InvalidOperationException){/* Exited during enumeration. */}
    }
    // WebView runs from the system runtime, but its children hold Basalt's cache
    // open. Include descendants of our own processes, never all browser images.
    if(owned.Count>0)try {
      var parents=new List<KeyValuePair<int,int>>();
      using(var query=new ManagementObjectSearcher("SELECT ProcessId, ParentProcessId FROM Win32_Process"))using(var records=query.Get())
        foreach(ManagementObject record in records)using(record)parents.Add(new KeyValuePair<int,int>(Convert.ToInt32(record["ProcessId"]),Convert.ToInt32(record["ParentProcessId"])));
      bool added;do{added=false;foreach(var record in parents)if(owned.Contains(record.Value)&&!preserved.Contains(record.Key))added=owned.Add(record.Key)||added;}while(added);
    }catch(ManagementException){}catch(UnauthorizedAccessException){}
    foreach(int id in owned)try{using(var process=Process.GetProcessById(id)){try{if(!process.HasExited)process.Kill();}catch(System.ComponentModel.Win32Exception error){if(!process.HasExited)throw new IOException("无法关闭 Basalt 子进程："+id,error);}if(!process.WaitForExit(10000))throw new IOException("Basalt 子进程仍未退出："+id);}}
      catch(ArgumentException){}catch(InvalidOperationException){}
  }
  public static void RemoveRegistration(string root) {
    foreach(var hive in new[]{Registry.CurrentUser,Registry.LocalMachine}){
      foreach(string key in new[]{@"Software\Microsoft\Windows\CurrentVersion\Uninstall\Basalt",@"Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\Basalt",@"Software\Basalt\Basalt"}){
        bool owned=false;using(var registration=hive.OpenSubKey(key)){if(registration==null)continue;string location=Convert.ToString(registration.GetValue("InstallLocation",registration.GetValue("",null)));owned=!String.IsNullOrWhiteSpace(location)&&Same(location.Trim('"'),root);}
        if(owned)hive.DeleteSubKeyTree(key,false);
      }
    }
    using(var startup=Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run",true))
      if(startup!=null){string command=Convert.ToString(startup.GetValue("Basalt",""));if(command.StartsWith("\""+Path.Combine(root,"BasaltLauncher.exe")+"\"",PathComparison)||String.Equals(command,Path.Combine(root,"BasaltLauncher.exe"),PathComparison))startup.DeleteValue("Basalt",false);}
  }
  public static void RemoveApplication(string root,bool keepData) {
    root=Full(root);ValidateInstalledRoot(root);StopOwnProcesses(root);
    CleanFiles(root,ProfileDirectories(),new[]{Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),Environment.GetFolderPath(Environment.SpecialFolder.Programs),Environment.GetFolderPath(Environment.SpecialFolder.CommonDesktopDirectory),Environment.GetFolderPath(Environment.SpecialFolder.CommonPrograms)},keepData);
    RemoveRegistration(root);File.Delete(Path.Combine(root,Marker));
  }
}

#if BASALT_MAINTENANCE
public static class BasaltMaintenance {
  [STAThread] public static int Main(string[] args) {
    try {
      if(args.Length<3||args[0]!="--remove"||args[1]!="--root")throw new ArgumentException("缺少有效的卸载参数。");
      bool keep=args.Length==4&&args[3]=="--keep-data";
      if(args.Length!=3&&!keep)throw new ArgumentException("未知的卸载参数。");
      BasaltLifecycle.RemoveApplication(args[2],keep);return 0;
    }catch(Exception error){try{File.WriteAllText(Path.Combine(Path.GetTempPath(),"Basalt-uninstall-error.log"),error.ToString(),new UTF8Encoding(false));}catch{}return 1;}
  }
}
#endif
