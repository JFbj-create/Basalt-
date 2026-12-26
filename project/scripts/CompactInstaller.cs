using System;
using System.IO;
using System.IO.Compression;
using System.Text;
using System.Reflection;
using System.Security.Cryptography;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using System.Security.Principal;
using Microsoft.Win32;

[assembly:AssemblyVersion("0.2.45.0")]
[assembly:AssemblyFileVersion("0.2.45.0")]
[assembly:AssemblyProduct("Basalt")]
[assembly:AssemblyTitle("Basalt 0.2.45 Setup")]

public static class CompactInstaller {
  const string Magic="BASALT044COMPACT";
  public static readonly JavaScriptSerializer Json=new JavaScriptSerializer(){MaxJsonLength=16*1024*1024};
  public static string Resources;
  static long PayloadOffset,PayloadLength;
  public static string Log=Path.Combine(WorkDirectory(),"Basalt-0.2.45-compact-install.log");
  static string WorkDirectory(){
    if(Directory.Exists(@"F:\")){
      try{string preferred=@"F:\balast\work\installer-runtime";Directory.CreateDirectory(preferred);return preferred;}
      catch(UnauthorizedAccessException){}catch(IOException){}
    }
    string fallback=Path.Combine(Path.GetTempPath(),"BasaltInstaller");Directory.CreateDirectory(fallback);return fallback;
  }
  public static void Note(string text){File.AppendAllText(Log,DateTime.UtcNow.ToString("o")+" "+text+Environment.NewLine,Encoding.UTF8);}
  public static string Quote(string value){
    if(value==null)return "\"\"";
    var result=new StringBuilder("\"");int slashes=0;
    foreach(char c in value){if(c=='\\'){slashes++;continue;}if(c=='\"'){result.Append('\\',slashes*2+1);result.Append(c);}else{result.Append('\\',slashes);result.Append(c);}slashes=0;}
    result.Append('\\',slashes*2);result.Append('"');return result.ToString();
  }
  public static string Root(string value){
    string full=Path.GetFullPath(value).TrimEnd('\\');
    if(full==Path.GetPathRoot(full).TrimEnd('\\')||full.IndexOfAny(new[]{'"','\r','\n','\0'})>=0)throw new ArgumentException("请选择独立的软件安装目录。");
    return BasaltLifecycle.CheckInstallRoot(full);
  }
  public static string DefaultRoot(){
    if(Directory.Exists(@"F:\"))return @"F:\balast\Basalt";
    string saved=Registry.GetValue(@"HKEY_CURRENT_USER\Software\Basalt\Basalt","",null) as string;
    return String.IsNullOrWhiteSpace(saved)?Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"Programs","Basalt"):saved;
  }
  static string CleanRegistryPath(object value){
    string text=value==null?"":Convert.ToString(value).Trim();
    if(text.Length>=2&&text[0]=='"'){int end=text.IndexOf('"',1);if(end>1)text=text.Substring(1,end-1);}
    else {int separator=text.IndexOf(" /",StringComparison.Ordinal);if(separator>0)text=text.Substring(0,separator);}
    return text;
  }
  public static string ExistingInstallRoot(){
    foreach(string key in new[]{
      @"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Uninstall\Basalt",
      @"HKEY_LOCAL_MACHINE\Software\Microsoft\Windows\CurrentVersion\Uninstall\Basalt",
      @"HKEY_LOCAL_MACHINE\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\Basalt"}){
      string root=CleanRegistryPath(Registry.GetValue(key,"InstallLocation",null));
      if(String.IsNullOrWhiteSpace(root))root=CleanRegistryPath(Registry.GetValue(key,"",null));
      if(!String.IsNullOrWhiteSpace(root))return root;
    }
    string remembered=CleanRegistryPath(Registry.GetValue(@"HKEY_CURRENT_USER\Software\Basalt\Basalt","",null));
    return remembered;
  }
  public static string ExistingUninstaller(){
    foreach(string key in new[]{
      @"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Uninstall\Basalt",
      @"HKEY_LOCAL_MACHINE\Software\Microsoft\Windows\CurrentVersion\Uninstall\Basalt",
      @"HKEY_LOCAL_MACHINE\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\Basalt"}){
      string command=CleanRegistryPath(Registry.GetValue(key,"UninstallString",null));
      if(!String.IsNullOrWhiteSpace(command)&&File.Exists(command))return command;
    }
    string root=ExistingInstallRoot();string fallback=String.IsNullOrWhiteSpace(root)?"":Path.Combine(root,"uninstall.exe");
    return File.Exists(fallback)?fallback:"";
  }
  public static bool HasExistingInstallation(){return !String.IsNullOrWhiteSpace(ExistingUninstaller());}
  static bool HasRegisteredInstallation(){
    foreach(string key in new[]{
      @"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Uninstall\Basalt",
      @"HKEY_LOCAL_MACHINE\Software\Microsoft\Windows\CurrentVersion\Uninstall\Basalt",
      @"HKEY_LOCAL_MACHINE\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\Basalt"}){
      if(Registry.GetValue(key,"UninstallString",null)!=null||Registry.GetValue(key,"InstallLocation",null)!=null)return true;
    }
    return false;
  }
  public static async Task UninstallExisting(Action<string> progress,bool silent){
    string uninstaller=ExistingUninstaller();
    if(String.IsNullOrWhiteSpace(uninstaller)){if(progress!=null)progress("未发现可用的旧版卸载程序。");return;}
    string root=Root(Path.GetDirectoryName(uninstaller));
    if(progress!=null)progress("正在卸载旧版 Basalt…");
    await RunUninstaller(uninstaller,root,silent);
    if(HasRegisteredInstallation()||File.Exists(Path.Combine(root,"BasaltLauncher.exe")))throw new Exception("旧版卸载程序已退出，但仍有安装记录或主程序残留。请完成卸载后重试。");
    try{File.Delete(uninstaller);}catch{}
    if(progress!=null)progress("旧版 Basalt 已卸载，正在打开安装页面…");
  }
  public static Task RunUninstaller(string uninstaller,string root,bool silent){
    root=Root(root);
    if(!String.Equals(Path.GetDirectoryName(Path.GetFullPath(uninstaller)),root,StringComparison.OrdinalIgnoreCase))throw new ArgumentException("旧版卸载路径不匹配。");
    // NSIS normally launches a temporary child and exits immediately. _?= must
    // be the final, unquoted argument so WaitForExit tracks the real uninstall.
    return Task.Run(()=>{
      string keepData=File.Exists(Path.Combine(root,BasaltLifecycle.Marker))?"/KEEPDATA ":"";
      var start=new ProcessStartInfo(uninstaller,(silent?"/S ":"")+keepData+"_?="+root){UseShellExecute=true,WindowStyle=silent?ProcessWindowStyle.Hidden:ProcessWindowStyle.Normal,WorkingDirectory=Path.GetTempPath()};
      using(var process=Process.Start(start)){if(process==null)throw new Exception("无法启动旧版卸载程序。");process.WaitForExit();if(process.ExitCode!=0)throw new Exception("旧版卸载未完成，退出代码："+process.ExitCode);}
      if(File.Exists(uninstaller))File.Delete(uninstaller);
      if(Directory.Exists(root)&&Directory.GetFileSystemEntries(root).Length==0)Directory.Delete(root);
    });
  }
  public static int PrepareExistingInstallation(){
    if(!HasExistingInstallation())return 0;
    string root=ExistingInstallRoot();
    var choice=MessageBox.Show("检测到电脑中已经安装 Basalt。\n\n安装新版本前需要先卸载旧版本：\n"+root+"\n\n点击“是”打开卸载程序；卸载完成后才会进入新的安装页面。","检测到已有 Basalt",MessageBoxButtons.YesNo,MessageBoxIcon.Information);
    if(choice!=DialogResult.Yes)return 1;
    try{
      UninstallExisting(null,false).GetAwaiter().GetResult();
      return 0;
    }catch(Exception error){MessageBox.Show(error.Message+"\n请关闭旧版 Basalt 后重新打开安装包。","旧版 Basalt 未卸载",MessageBoxButtons.OK,MessageBoxIcon.Error);return 1;}
  }
  public static bool WaitForPreviousRemoval(){
    for(int attempt=0;attempt<60;attempt++){
      if(!HasRegisteredInstallation())return true;
      System.Threading.Thread.Sleep(500);
    }
    return !HasRegisteredInstallation();
  }
  public static List<Dictionary<string,object>> Rows(object value){
    var rows=new List<Dictionary<string,object>>();var sequence=value as IEnumerable;
    if(sequence!=null)foreach(var row in sequence){var item=row as Dictionary<string,object>;if(item!=null)rows.Add(item);}return rows;
  }
  public static string Text(Dictionary<string,object> item,string key){object value;return item.TryGetValue(key,out value)&&value!=null?Convert.ToString(value):"";}
  public static bool Flag(Dictionary<string,object> item,string key){object value;return item.TryGetValue(key,out value)&&value is bool&&(bool)value;}
  public static List<Dictionary<string,object>> Components(){var data=Json.Deserialize<Dictionary<string,object>>(File.ReadAllText(Path.Combine(Resources,"compact-components.json"),Encoding.UTF8));return Rows(data["components"]);}
  static string Hash(Stream stream){using(var sha=SHA256.Create())return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-","").ToLowerInvariant();}
  public static void OpenPayload(bool verifyOnly){
    string self=Assembly.GetExecutingAssembly().Location;
    using(var file=new FileStream(self,FileMode.Open,FileAccess.Read,FileShare.Read)){
      if(file.Length>900000000)throw new InvalidDataException("安装包超过 900 MB 硬性上限。");
      if(file.Length<56)throw new InvalidDataException("安装包缺少数据。");
      file.Seek(-56,SeekOrigin.End);var reader=new BinaryReader(file,Encoding.UTF8,true);
      long offset=reader.ReadInt64();string expected=BitConverter.ToString(reader.ReadBytes(32)).Replace("-","").ToLowerInvariant();string magic=Encoding.ASCII.GetString(reader.ReadBytes(16));
      if(magic!=Magic||offset<1||offset>=file.Length-56)throw new InvalidDataException("安装包数据尾部无效。");
      using(var segment=new CompactSlice(file,offset,file.Length-offset-56)){
        if(Hash(segment)!=expected)throw new InvalidDataException("安装包完整性校验失败。");
        Note("Embedded payload SHA-256 verified");segment.Position=0;
        using(var archive=new ZipArchive(segment,ZipArchiveMode.Read,true)){
          foreach(string name in new[]{"core-setup.exe","compact-components.json","ToolInventory.psm1","Get-ToolInventory.ps1","Install-SelectedComponents.ps1","InstallerOperations.dll","host-toolchain-fix.zip"})if(archive.GetEntry(name)==null)throw new InvalidDataException("缺少安装组件："+name);
          foreach(var entry in archive.Entries){if(entry.FullName!=Path.GetFileName(entry.FullName)||entry.FullName.IndexOfAny(new[]{':','\\','/'})>=0)throw new InvalidDataException("安装数据路径无效。");}
          Dictionary<string,object> manifest;
          using(var input=new StreamReader(archive.GetEntry("compact-components.json").Open(),Encoding.UTF8))manifest=Json.Deserialize<Dictionary<string,object>>(input.ReadToEnd());
          var assets=Rows(manifest["requiredAssets"]);
          foreach(var component in Rows(manifest["components"]))foreach(var asset in Rows(component["assets"]))if(asset.ContainsKey("embedded"))assets.Add(asset);
          foreach(var asset in assets){string name=Text(asset,"embedded");var entry=archive.GetEntry(name);if(entry==null||entry.Length!=Convert.ToInt64(asset["size"]))throw new InvalidDataException("安装包缺少资源或大小错误："+name);}
          if(verifyOnly){Note("Single EXE size and resource layout verified");return;}
          PayloadOffset=offset;PayloadLength=file.Length-offset-56;
          Resources=Path.Combine(WorkDirectory(),"Basalt045-"+Guid.NewGuid().ToString("N"));Directory.CreateDirectory(Resources);
          foreach(var entry in archive.Entries)if(entry.FullName.EndsWith(".ps1")||entry.FullName.EndsWith(".psm1")||entry.FullName=="compact-components.json"||entry.FullName=="InstallerOperations.dll"){
            using(var input=entry.Open())using(var output=File.Create(Path.Combine(Resources,entry.FullName)))input.CopyTo(output);
          }
        }
      }
    }
  }
  static Task PrepareResources(IEnumerable<string> ids,bool core,Action<string> progress){
    var wanted=new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    if(core)wanted.Add("core-setup.exe");
    var selected=new HashSet<string>(ids,StringComparer.OrdinalIgnoreCase);
    var manifest=Json.Deserialize<Dictionary<string,object>>(File.ReadAllText(Path.Combine(Resources,"compact-components.json"),Encoding.UTF8));
    foreach(var asset in Rows(manifest["requiredAssets"]))wanted.Add(Text(asset,"embedded"));
    foreach(var component in Rows(manifest["components"]))if(selected.Contains(Text(component,"id")))foreach(var asset in Rows(component["assets"]))if(asset.ContainsKey("embedded"))wanted.Add(Text(asset,"embedded"));
    return Task.Run(()=>{
      using(var file=File.OpenRead(Assembly.GetExecutingAssembly().Location))using(var segment=new CompactSlice(file,PayloadOffset,PayloadLength))using(var archive=new ZipArchive(segment,ZipArchiveMode.Read)){
        long total=0,done=0;foreach(string name in wanted){var entry=archive.GetEntry(name);if(entry==null)throw new InvalidDataException("缺少安装资源："+name);total+=entry.Length;}
        var clock=Stopwatch.StartNew();long last=0;byte[] buffer=new byte[1024*1024];
        foreach(string name in wanted){var entry=archive.GetEntry(name);string target=Path.Combine(Resources,name);
          using(var input=entry.Open())using(var output=File.Create(target))for(int count;(count=input.Read(buffer,0,buffer.Length))>0;){output.Write(buffer,0,count);done+=count;if(clock.ElapsedMilliseconds-last>=150||done==total){progress(Json.Serialize(new{state="prepare",message="正在准备所需安装资源："+name,path=target,bytes=done,total=total,percent=total>0?(int)(done*100/total):100}));last=clock.ElapsedMilliseconds;}}
        }
      }
    });
  }
  public static Task<string> Run(string program,IEnumerable<string> arguments,Action<string> progress,int timeout=7200000,string rawArguments=null){
    return Task.Run(()=>{
      if(String.Equals(Path.GetFileName(program),"powershell.exe",StringComparison.OrdinalIgnoreCase)){
        if(rawArguments!=null)throw new ArgumentException("PowerShell requires structured arguments.");
        program=PowerShellProgram;arguments=PowerShellArguments(arguments);
      }
      var words=new List<string>();foreach(string item in arguments)words.Add(Quote(item));
      var start=new ProcessStartInfo(program,rawArguments??String.Join(" ",words)){UseShellExecute=false,CreateNoWindow=true,RedirectStandardOutput=true,RedirectStandardError=true,WorkingDirectory=Resources};
      start.StandardOutputEncoding=Encoding.UTF8;start.StandardErrorEncoding=Encoding.UTF8;
      using(var process=new Process(){StartInfo=start}){
        var stdout=new StringBuilder();var stderr=new StringBuilder();
        process.OutputDataReceived+=(sender,e)=>{if(e.Data!=null){lock(stdout)stdout.AppendLine(e.Data);Note(e.Data);if(progress!=null)progress(e.Data);}};
        process.ErrorDataReceived+=(sender,e)=>{if(e.Data!=null){lock(stderr)stderr.AppendLine(e.Data);Note(e.Data);}};
        process.Start();process.BeginOutputReadLine();process.BeginErrorReadLine();
        if(!process.WaitForExit(timeout)){try{process.Kill();}catch{}throw new TimeoutException("安装或检测超时。");}process.WaitForExit();
        if(process.ExitCode!=0&&process.ExitCode!=3010)throw new Exception("组件操作失败 ("+process.ExitCode+")。"+stderr.ToString()+stdout.ToString());
        return stdout.ToString();
      }
    });
  }
  public static string PowerShellProgram { get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System),@"WindowsPowerShell\v1.0\powershell.exe"); } }
  static string PowerShellLiteral(string value){return "'"+(value??"").Replace("'","''")+"'";}
  public static string[] PowerShellArguments(IEnumerable<string> arguments){
    var words=new List<string>(arguments);int file=words.IndexOf("-File");
    if(file<0||file+1>=words.Count)throw new ArgumentException("Missing PowerShell script.");
    var command=new StringBuilder("[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false);$OutputEncoding=[Console]::OutputEncoding;$ErrorActionPreference='Stop';try{& ");
    command.Append(PowerShellLiteral(words[file+1]));
    for(int i=file+2;i<words.Count;i++){
      string parameter=words[i];
      if(parameter!="-InstallRoot"&&parameter!="-Selected"&&parameter!="-ResourceDirectory"&&parameter!="-ManifestFile"&&parameter!="-ProgressFile"&&parameter!="-PlanOnly")throw new ArgumentException("Unsupported installer script parameter: "+parameter);
      command.Append(' ').Append(parameter);
      if(parameter!="-PlanOnly"){
        if(++i>=words.Count)throw new ArgumentException("Missing installer script parameter value.");
        command.Append(' ').Append(PowerShellLiteral(words[i]));
      }
    }
    // Initialize UTF-8 before the child script is parsed, so even early parser
    // and module-import diagnostics match our redirected UTF-8 readers.
    command.Append(";if(-not $?){exit 1}}catch{[Console]::Error.WriteLine(($_|Out-String));exit 1}");
    return new[]{"-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass","-OutputFormat","Text","-Command",command.ToString()};
  }
  public static string[] ScriptArgs(string name,string root){return new[]{"-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass","-File",Path.Combine(Resources,name),"-InstallRoot",Root(root)};}
  public static async Task<List<Dictionary<string,object>>> Inventory(string root){
    string output=await Run("powershell.exe",ScriptArgs("Get-ToolInventory.ps1",root),null,180000);
    return Rows(Json.DeserializeObject(output.Trim().TrimStart('\uFEFF')));
  }
  public static async Task Install(string root,IEnumerable<string> ids,bool core,Action<string> progress,bool desktopShortcut=true,bool startMenuShortcut=true){
    root=Root(root);
    var selected=new List<string>(ids);
    await PrepareResources(selected,core,progress);
    if(core){
      progress(Json.Serialize(new{state="core",message="正在安装 Basalt 主程序…",path=root}));
      Directory.CreateDirectory(root);
      using(var watcher=new FileSystemWatcher(root){IncludeSubdirectories=true,NotifyFilter=NotifyFilters.FileName}){
        long last=0;FileSystemEventHandler updated=(s,e)=>{long now=DateTime.UtcNow.Ticks;if(now-System.Threading.Interlocked.Read(ref last)<TimeSpan.TicksPerMillisecond*200)return;System.Threading.Interlocked.Exchange(ref last,now);progress(Json.Serialize(new{state="core",message="正在安装主程序文件",path=e.FullPath}));};
        watcher.Created+=updated;watcher.EnableRaisingEvents=true;
        await Run(Path.Combine(Resources,"core-setup.exe"),new string[0],null,7200000,"/S /NS /D="+root);
      }
      string uninstall=Path.Combine(root,"uninstall.exe");
      if(!File.Exists(uninstall))throw new IOException("主程序安装未生成卸载程序，安装尚未完成。");
      const string uninstallKey=@"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Uninstall\Basalt";
      Registry.SetValue(uninstallKey,"UninstallString",Quote(uninstall));
      Registry.SetValue(uninstallKey,"QuietUninstallString",Quote(uninstall)+" /S");
      Registry.SetValue(uninstallKey,"DisplayVersion","0.2.45");
      Registry.SetValue(uninstallKey,"DisplayIcon",Path.Combine(root,"BasaltLauncher.exe"));
      BasaltLifecycle.RegisterFiles(root);
      BasaltLifecycle.ConfigureShortcuts(root,desktopShortcut,startMenuShortcut);
    }
    var args=new List<string>(ScriptArgs("Install-SelectedComponents.ps1",root));args.Add("-Selected");args.Add(String.Join(",",selected));args.Add("-ResourceDirectory");args.Add(Resources);
    bool needsAdmin=false;
    if(selected.Contains("msvc")||selected.Contains("vscommunity")) {
      var inventory=await Inventory(root);
      foreach(string id in new[]{"msvc","vscommunity"})if(selected.Contains(id)){bool present=false;foreach(var row in inventory)if(Text(row,"id")==id&&Flag(row,"installed"))present=true;if(!present)needsAdmin=true;}
    }
    bool admin=new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(WindowsBuiltInRole.Administrator);
    try {
    if(needsAdmin&&!admin) {
      progress("正在请求 Windows 权限，以静默安装所选微软 C++ 工具…");
      string progressFile=Path.Combine(Resources,"elevated-progress.jsonl");File.WriteAllText(progressFile,"",new UTF8Encoding(false));args.Add("-ProgressFile");args.Add(progressFile);
      var words=new List<string>();foreach(string word in PowerShellArguments(args))words.Add(Quote(word));
      await Task.Run(()=>{var start=new ProcessStartInfo(PowerShellProgram,String.Join(" ",words)){UseShellExecute=true,Verb="runas",WindowStyle=ProcessWindowStyle.Hidden,WorkingDirectory=Resources};using(var process=Process.Start(start))using(var stream=new FileStream(progressFile,FileMode.Open,FileAccess.Read,FileShare.ReadWrite))using(var reader=new StreamReader(stream,Encoding.UTF8)){
        string pending="";do{pending+=reader.ReadToEnd();int at;while((at=pending.IndexOf('\n'))>=0){string line=pending.Substring(0,at).TrimEnd('\r');pending=pending.Substring(at+1);if(line.Length>0){Note(line);progress(line);}}}while(!process.WaitForExit(200));
        pending+=reader.ReadToEnd();foreach(string line in pending.Split('\n'))if(line.Trim().Length>0)progress(line.Trim());
        if(process.ExitCode!=0&&process.ExitCode!=3010)throw new Exception("微软工具安装未完成，请查看 tools\\installation-report.json。");}});
    } else await Run("powershell.exe",args,progress);
    } catch(Exception error) {
      string reportPath=Path.Combine(root,"tools","installation-report.json");
      if(File.Exists(reportPath)) {
        var report=Json.Deserialize<Dictionary<string,object>>(File.ReadAllText(reportPath,Encoding.UTF8));
        var failures=new List<string>();
        foreach(var component in Rows(report["components"]))if(Text(component,"status")=="failed")failures.Add(Text(component,"name")+"："+Text(component,"error"));
        if(failures.Count>0)throw new Exception("以下组件安装失败，其他所选组件已继续处理：\n\n"+String.Join("\n\n",failures)+"\n\n详细报告："+reportPath,error);
      }
      throw;
    }
  }
  [STAThread] public static int Main(string[] args){
    try{
      // Diagnostic JSON modes must use the same encoding as child scripts.
      // A normal GUI launch may have no console handle at all.
      try{
        Console.SetOut(new StreamWriter(Console.OpenStandardOutput(),new UTF8Encoding(false)){AutoFlush=true});
        Console.SetError(new StreamWriter(Console.OpenStandardError(),new UTF8Encoding(false)){AutoFlush=true});
      }catch(IOException){}catch(InvalidOperationException){}
      Note("Arguments: "+String.Join(" | ",args));
      Application.EnableVisualStyles();Application.SetCompatibleTextRenderingDefault(false);
      bool verify=false,silent=false,inventory=false,plan=false,componentsOnly=false,continueAfterUninstall=false;string root=DefaultRoot(),selected=null,selfTest=null,progressTest=null;
      foreach(string arg in args){if(arg=="--verify-only")verify=true;else if(arg=="/S"||arg=="--silent")silent=true;else if(arg=="--inventory-json")inventory=true;else if(arg=="--plan-json")plan=true;else if(arg=="--components-only")componentsOnly=true;else if(arg=="--continue-after-uninstall")continueAfterUninstall=true;else if(arg.StartsWith("/D=",StringComparison.OrdinalIgnoreCase))root=arg.Substring(3).Trim('"');else if(arg.StartsWith("--select="))selected=arg.Substring(9);else if(arg.StartsWith("--ui-self-test="))selfTest=arg.Substring(15);else if(arg.StartsWith("--progress-self-test="))progressTest=arg.Substring(21);}
      OpenPayload(verify);if(verify)return 0;root=Root(root);
      if(inventory){Console.WriteLine(Json.Serialize(Inventory(root).GetAwaiter().GetResult()));return 0;}
      if(plan){var words=new List<string>(ScriptArgs("Install-SelectedComponents.ps1",root));words.Add("-Selected");words.Add(selected??"");words.Add("-PlanOnly");Console.WriteLine(Run("powershell.exe",words,null).GetAwaiter().GetResult());return 0;}
      if(silent){if(!componentsOnly&&HasExistingInstallation())UninstallExisting(text=>Note(text),true).GetAwaiter().GetResult();Install(root,(selected??"").Split(','),!componentsOnly,text=>Note(text)).GetAwaiter().GetResult();return 0;}
      if(continueAfterUninstall&&!WaitForPreviousRemoval()){MessageBox.Show("旧版 Basalt 的卸载清理尚未完成，请关闭旧版程序后重试。","卸载未完成",MessageBoxButtons.OK,MessageBoxIcon.Error);return 1;}
      if(!continueAfterUninstall&&String.IsNullOrWhiteSpace(selfTest)&&progressTest==null){int preparation=PrepareExistingInstallation();if(preparation!=0)return preparation==2?0:2;}
      using(var form=new CompactWizard(root)){
        if(selfTest!=null){form.SelfTest(selfTest);return 0;}
        if(progressTest!=null){form.ProgressSelfTest(progressTest);return 0;}
        Application.Run(form);return form.Success?0:2;
      }
    }catch(Exception error){try{Note(error.ToString());}catch{}if(Array.IndexOf(args,"/S")<0&&Array.IndexOf(args,"--silent")<0&&Array.IndexOf(args,"--verify-only")<0)MessageBox.Show(error.Message+"\n日志："+Log,"Basalt 安装",MessageBoxButtons.OK,MessageBoxIcon.Error);return 1;}
  }
}

public sealed class ComponentChoice {
  public Dictionary<string,object> Item;public bool Existing;public string ExistingPath;
  public bool IsEngine { get { return CompactInstaller.Flag(Item,"engine") || CompactInstaller.Text(Item,"id")=="powerinfer"; } }
  public override string ToString(){var group=IsEngine?"推理 / 生成引擎":"工具组件";return "【"+group+"】 "+CompactInstaller.Text(Item,"name")+ (Item.ContainsKey("unavailableReason")?"  · 需 WSL / Linux 部署，暂不可勾选":Existing?"  · 已安装，将跳过":CompactInstaller.Flag(Item,"bundled")?"  · 包内压缩组件，离线可选":"  · 勾选后联网下载");}
}
public sealed class ComponentListBox:ListBox {
  readonly HashSet<ComponentChoice> checkedItems=new HashSet<ComponentChoice>();
  public event ItemCheckEventHandler ItemCheck;
  public event EventHandler CheckedChanged;
  public ComponentListBox(){DrawMode=DrawMode.OwnerDrawFixed;ItemHeight=52;IntegralHeight=false;BorderStyle=BorderStyle.FixedSingle;BackColor=Color.White;SetStyle(ControlStyles.OptimizedDoubleBuffer,true);AccessibleRole=AccessibleRole.List;}
  public IEnumerable<ComponentChoice> CheckedItems {get{foreach(ComponentChoice item in Items)if(checkedItems.Contains(item))yield return item;}}
  public bool GetItemChecked(int index){return checkedItems.Contains((ComponentChoice)Items[index]);}
  public void SetItemChecked(int index,bool value){
    var item=(ComponentChoice)Items[index];var change=new ItemCheckEventArgs(index,value?CheckState.Checked:CheckState.Unchecked,GetItemChecked(index)?CheckState.Checked:CheckState.Unchecked);
    if(ItemCheck!=null)ItemCheck(this,change);if(change.NewValue==CheckState.Checked)checkedItems.Add(item);else checkedItems.Remove(item);Invalidate();if(CheckedChanged!=null)CheckedChanged(this,EventArgs.Empty);
  }
  public void ResetItems(){checkedItems.Clear();Items.Clear();}
  protected override void OnMouseDown(MouseEventArgs e){base.OnMouseDown(e);int index=IndexFromPoint(e.Location);if(Enabled&&e.Button==MouseButtons.Left&&index>=0)SetItemChecked(index,!GetItemChecked(index));}
  protected override void OnKeyDown(KeyEventArgs e){if(e.KeyCode==Keys.Space&&SelectedIndex>=0){SetItemChecked(SelectedIndex,!GetItemChecked(SelectedIndex));e.Handled=true;e.SuppressKeyPress=true;}else base.OnKeyDown(e);}
  protected override void OnDrawItem(DrawItemEventArgs e){
    if(e.Index<0||e.Index>=Items.Count)return;var item=(ComponentChoice)Items[e.Index];bool check=GetItemChecked(e.Index),selected=(e.State&DrawItemState.Selected)!=0,blocked=item.Existing||item.Item.ContainsKey("unavailableReason")||!Enabled;
    using(var background=new SolidBrush(check?Color.FromArgb(231,245,241):selected?Color.FromArgb(242,246,247):Color.White))e.Graphics.FillRectangle(background,e.Bounds);
    var box=new Rectangle(e.Bounds.Left+14,e.Bounds.Top+17,18,18);
    System.Windows.Forms.VisualStyles.CheckBoxState state=blocked?(check?System.Windows.Forms.VisualStyles.CheckBoxState.CheckedDisabled:System.Windows.Forms.VisualStyles.CheckBoxState.UncheckedDisabled):check?System.Windows.Forms.VisualStyles.CheckBoxState.CheckedNormal:System.Windows.Forms.VisualStyles.CheckBoxState.UncheckedNormal;
    CheckBoxRenderer.DrawCheckBox(e.Graphics,box.Location,state);
    string badge=item.Existing?"已安装":item.Item.ContainsKey("unavailableReason")?"外部部署":CompactInstaller.Flag(item.Item,"bundled")?"离线可选":"联网安装";
    Color muted=Color.FromArgb(104,119,128),accent=Color.FromArgb(25,101,89);
    using(var title=new Font(Font.FontFamily,9.5f,FontStyle.Bold))TextRenderer.DrawText(e.Graphics,CompactInstaller.Text(item.Item,"name"),title,new Rectangle(e.Bounds.Left+43,e.Bounds.Top+7,e.Bounds.Width-143,22),blocked?muted:Color.FromArgb(30,48,56),TextFormatFlags.EndEllipsis|TextFormatFlags.NoPrefix);
    string hint=item.Existing?"已有可用版本，自动跳过":item.Item.ContainsKey("unavailableReason")?"需要已有 WSL / Linux 服务":CompactInstaller.Flag(item.Item,"bundled")?"安装包内提供，勾选后解压":"按需下载 · 校验后安装";
    using(var small=new Font(Font.FontFamily,8.2f))TextRenderer.DrawText(e.Graphics,hint,small,new Rectangle(e.Bounds.Left+43,e.Bounds.Top+29,e.Bounds.Width-55,18),muted,TextFormatFlags.EndEllipsis|TextFormatFlags.NoPrefix);
    TextRenderer.DrawText(e.Graphics,badge,Font,new Rectangle(e.Bounds.Right-90,e.Bounds.Top+9,78,20),item.Existing?muted:accent,TextFormatFlags.Right|TextFormatFlags.NoPrefix);
    using(var line=new Pen(Color.FromArgb(237,241,243)))e.Graphics.DrawLine(line,e.Bounds.Left+12,e.Bounds.Bottom-1,e.Bounds.Right-12,e.Bounds.Bottom-1);
    if(Focused&&selected)e.DrawFocusRectangle();
  }
}
public sealed class CompactWizard:Form {
  Panel[] pages;TextBox folder,installPath;ComponentListBox toolChoices,engineChoices;CheckBox agreement,desktopShortcut,startMenuShortcut;Label detail,status,selectionSummary;ComponentChoice activeChoice;Button scan,next,back,cancel,browse;ProgressBar progress;bool loading,busy,testing;int page;public bool Success;
  public CompactWizard(string root){
    Text="Basalt 0.2.45 安装";ClientSize=new Size(940,720);FormBorderStyle=FormBorderStyle.FixedSingle;MaximizeBox=false;StartPosition=FormStartPosition.CenterScreen;Font=new Font("Microsoft YaHei UI",9);BackColor=Color.FromArgb(247,249,250);Icon=System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath);
    pages=new Panel[3];for(int i=0;i<pages.Length;i++){pages[i]=new Panel(){Bounds=new Rectangle(0,0,940,646),Visible=false};pages[i].Controls.Add(new Label(){Text="01  许可说明     /     02  安装位置     /     03  可选组件",ForeColor=Color.FromArgb(100,119,128),Bounds=new Rectangle(30,73,690,24)});Controls.Add(pages[i]);}
    BuildDisclaimerPage();BuildFolderPage(root);BuildComponentsPage();
    back=new Button(){Text="上一步",Bounds=new Rectangle(576,666,100,36),Enabled=false};back.Click+=(s,e)=>SetPage(page-1);Controls.Add(back);
    cancel=new Button(){Text="取消",Bounds=new Rectangle(688,666,100,36)};cancel.Click+=(s,e)=>Close();Controls.Add(cancel);
    next=new Button(){Text="下一步",Bounds=new Rectangle(800,666,110,36),Enabled=false,BackColor=Color.FromArgb(25,101,89),ForeColor=Color.White,FlatStyle=FlatStyle.Flat};next.FlatAppearance.BorderSize=0;next.Click+=async(s,e)=>await NextPage();Controls.Add(next);
    FormClosing+=(s,e)=>{if(busy)e.Cancel=true;};Shown+=(s,e)=>{if(!testing)SetPage(0);};
  }
  Label Heading(string text){return new Label(){Text=text,ForeColor=Color.FromArgb(27,48,56),Font=new Font(Font.FontFamily,21,FontStyle.Bold),Bounds=new Rectangle(28,22,720,42)};}
  void BuildDisclaimerPage(){
    var panel=pages[0];panel.Controls.Add(Heading("安装 Basalt 0.2.45"));
    panel.Controls.Add(new Label(){Text="开源资源免责说明",Font=new Font(Font.FontFamily,12,FontStyle.Bold),Bounds=new Rectangle(30,104,820,28)});
    panel.Controls.Add(new Label(){Text="Basalt 客户端基于开源项目，保留原作者版权与许可声明。\n可选第三方资源分别遵循其许可证；Seppia 使用 BUSL-1.1，含商业使用限制。\n安装前请查阅所选资源的许可证，模型权重另受各自许可约束。",Bounds=new Rectangle(30,145,815,120)});
    agreement=new CheckBox(){Text="我已阅读并同意上述开源资源免责说明",Bounds=new Rectangle(30,285,500,28),AutoSize=true};agreement.CheckedChanged+=(s,e)=>{if(page==0&&next!=null)next.Enabled=agreement.Checked;};panel.Controls.Add(agreement);
    panel.Controls.Add(new Label(){Text="点击“下一步”继续选择安装位置。",ForeColor=Color.FromArgb(66,83,94),Bounds=new Rectangle(30,350,700,25)});
  }
  void BuildFolderPage(string root){
    var panel=pages[1];panel.Controls.Add(Heading("选择安装位置"));
    panel.Controls.Add(new Label(){Text="请选择 Basalt 的软件安装目录。主程序和包内组件会安装到这里。",Bounds=new Rectangle(30,104,815,28)});
    panel.Controls.Add(new Label(){Text="软件安装目录",Bounds=new Rectangle(30,165,180,24)});
    folder=new TextBox(){Text=root,Bounds=new Rectangle(30,195,615,28),Anchor=AnchorStyles.Top|AnchorStyles.Left|AnchorStyles.Right};panel.Controls.Add(folder);
    browse=new Button(){Text="选择文件夹",Bounds=new Rectangle(655,193,110,31)};browse.Click+=(s,e)=>{using(var dialog=new FolderBrowserDialog(){SelectedPath=folder.Text,Description="选择 Basalt 安装目录"})if(dialog.ShowDialog(this)==DialogResult.OK)folder.Text=dialog.SelectedPath;};panel.Controls.Add(browse);
    panel.Controls.Add(new Label(){Text="安装位置可以选择其他磁盘。模型和聊天记录的位置可在软件中单独设置。",ForeColor=Color.FromArgb(66,83,94),Bounds=new Rectangle(30,255,815,25)});
    desktopShortcut=new CheckBox(){Text="创建桌面快捷方式",Checked=true,Bounds=new Rectangle(30,316,300,28)};panel.Controls.Add(desktopShortcut);
    startMenuShortcut=new CheckBox(){Text="创建开始菜单快捷方式",Checked=true,Bounds=new Rectangle(30,351,350,28)};panel.Controls.Add(startMenuShortcut);
    panel.Controls.Add(new Label(){Text="卸载说明\n普通卸载会清理安装目录，以及当前用户的聊天记录、设置和缓存。\n请使用独立的软件目录；安装目录之外的模型库不会被删除。",ForeColor=Color.FromArgb(66,83,94),Bounds=new Rectangle(30,422,870,86)});
  }
  void BuildComponentsPage(){
    var panel=pages[2];panel.Controls.Add(Heading("选择要下载的组件"));
    scan=new Button(){Text="重新检测",Bounds=new Rectangle(798,26,112,33)};scan.Click+=async(s,e)=>await Scan();panel.Controls.Add(scan);
    panel.Controls.Add(new Label(){Text="已内置 Basalt、Strata、llama.cpp\n以下均为可选组件，默认不勾选；已有版本会自动跳过。",BackColor=Color.FromArgb(231,242,239),ForeColor=Color.FromArgb(25,101,89),Padding=new Padding(12,5,0,0),Bounds=new Rectangle(30,108,880,48)});
    panel.Controls.Add(new Label(){Text="工具组件",Font=new Font(Font.FontFamily,10,FontStyle.Bold),Bounds=new Rectangle(30,170,420,24)});
    toolChoices=new ComponentListBox(){Bounds=new Rectangle(30,200,432,274),AccessibleName="可选工具组件"};WireChoices(toolChoices);panel.Controls.Add(toolChoices);
    panel.Controls.Add(new Label(){Text="推理 / 生成引擎",Font=new Font(Font.FontFamily,10,FontStyle.Bold),Bounds=new Rectangle(478,170,432,24)});
    engineChoices=new ComponentListBox(){Bounds=new Rectangle(478,200,432,274),AccessibleName="可选推理与生成引擎"};WireChoices(engineChoices);panel.Controls.Add(engineChoices);
    detail=new Label(){Bounds=new Rectangle(30,485,880,62),Padding=new Padding(10,7,10,3),BackColor=Color.White,ForeColor=Color.FromArgb(66,83,94),AutoEllipsis=true};panel.Controls.Add(detail);
    selectionSummary=new Label(){Text="已选择 0 项 · 可直接安装核心程序",Bounds=new Rectangle(30,555,880,22),ForeColor=Color.FromArgb(25,101,89)};panel.Controls.Add(selectionSummary);
    status=new Label(){Text="等待检测组件…",Bounds=new Rectangle(30,580,880,22),AutoEllipsis=true};panel.Controls.Add(status);
    progress=new ProgressBar(){Bounds=new Rectangle(30,605,880,8),Style=ProgressBarStyle.Blocks};panel.Controls.Add(progress);
    installPath=new TextBox(){Text="安装位置：",Bounds=new Rectangle(30,621,880,23),ReadOnly=true,BorderStyle=BorderStyle.None,BackColor=BackColor};panel.Controls.Add(installPath);
  }
  void WireChoices(ComponentListBox list){list.SelectedIndexChanged+=(s,e)=>{if(list.SelectedItem!=null){activeChoice=(ComponentChoice)list.SelectedItem;Detail();}};list.ItemCheck+=(s,e)=>{var item=list.Items[e.Index] as ComponentChoice;if(!loading&&item!=null&&(item.Existing||item.Item.ContainsKey("unavailableReason")))e.NewValue=CheckState.Unchecked;};list.CheckedChanged+=(s,e)=>UpdateSelection();}
  void UpdateSelection(){if(selectionSummary==null||loading)return;int count=0;long bytes=0;foreach(var list in new[]{toolChoices,engineChoices})if(list!=null)foreach(ComponentChoice choice in list.CheckedItems){count++;object value;if(choice.Item.TryGetValue("downloadBytes",out value)&&value!=null)bytes+=Convert.ToInt64(value);}selectionSummary.Text="已选择 "+count+" 项"+(count==0?" · 可直接安装核心程序":bytes>0?" · 已知下载量 "+Bytes(bytes)+"，其他资源按实际版本下载":" · 下载量按实际版本显示");}
  void SetPage(int target){
    if(target<0||target>2||busy)return;page=target;for(int i=0;i<pages.Length;i++)pages[i].Visible=i==page;back.Enabled=page>0&&!busy;cancel.Enabled=!busy;next.Text=page==2?(Success?"完成":"安装"):"下一步";next.Enabled=!busy&&(page!=0||agreement.Checked)&&(page!=2||(toolChoices.Items.Count+engineChoices.Items.Count)>0);
  }
  async Task NextPage(){
    if(busy)return;if(Success){Close();return;}
    if(page==0){SetPage(1);return;}
    if(page==1){try{folder.Text=CompactInstaller.Root(folder.Text);}catch(Exception error){MessageBox.Show(this,error.Message,"安装位置",MessageBoxButtons.OK,MessageBoxIcon.Information);return;}SetPage(2);await Scan();return;}
    await StartInstall();
  }
  async Task Scan(){
    if(busy)return;busy=true;next.Enabled=false;back.Enabled=false;scan.Enabled=false;folder.Enabled=false;browse.Enabled=false;progress.Style=ProgressBarStyle.Marquee;status.Text="正在检测已有工具…";
    try{var inventory=await CompactInstaller.Inventory(folder.Text);Populate(inventory);status.Text="检测完成。已安装项会跳过；请手动勾选需要的新组件。";}
    catch(Exception error){status.Text=error.Message;}
    finally{busy=false;scan.Enabled=true;folder.Enabled=true;browse.Enabled=true;progress.Style=ProgressBarStyle.Blocks;SetPage(page);}
  }
  public void Populate(List<Dictionary<string,object>> inventory){
    loading=true;activeChoice=null;toolChoices.ResetItems();engineChoices.ResetItems();
    var components=CompactInstaller.Components();
    components.Sort((a,b)=>{
      bool ae=CompactInstaller.Flag(a,"engine")||CompactInstaller.Text(a,"id")=="powerinfer";
      bool be=CompactInstaller.Flag(b,"engine")||CompactInstaller.Text(b,"id")=="powerinfer";
      return ae==be?StringComparer.OrdinalIgnoreCase.Compare(CompactInstaller.Text(a,"name"),CompactInstaller.Text(b,"name")):ae?1:-1;
    });
    foreach(var component in components){
      Dictionary<string,object> match=null;foreach(var row in inventory)if(CompactInstaller.Text(row,"id")==CompactInstaller.Text(component,"id")){match=row;break;}
      bool existing=match!=null&&CompactInstaller.Flag(match,"installed");
      var choice=new ComponentChoice(){Item=component,Existing=existing,ExistingPath=match==null?"":CompactInstaller.Text(match,"path")};
      (choice.IsEngine?engineChoices:toolChoices).Items.Add(choice);
    }
    loading=false;if(toolChoices.Items.Count>0)toolChoices.SelectedIndex=0;else if(engineChoices.Items.Count>0)engineChoices.SelectedIndex=0;UpdateSelection();
  }
  void Detail(){var item=activeChoice;if(item==null)return;detail.Text=CompactInstaller.Text(item.Item,"name")+"  ·  "+CompactInstaller.Text(item.Item,"description")+(item.Existing?"\n复用："+item.ExistingPath:item.Item.ContainsKey("downloadBytes")&&Convert.ToInt64(item.Item["downloadBytes"])>0?"\n需下载："+Bytes(Convert.ToInt64(item.Item["downloadBytes"])):"");}
  static string Bytes(double count){return (count/(1024*1024)).ToString("0.0")+" MB";}
  public void ShowProgress(string text){
    Dictionary<string,object> item;try{item=CompactInstaller.Json.Deserialize<Dictionary<string,object>>(text);}catch{status.Text=text;return;}
    status.Text=CompactInstaller.Text(item,"message");string path=CompactInstaller.Text(item,"path");if(path.Length>0)installPath.Text="当前位置："+path;
    object percent;if(item.TryGetValue("percent",out percent)&&percent!=null){progress.Style=ProgressBarStyle.Blocks;progress.Value=Math.Max(0,Math.Min(100,Convert.ToInt32(percent)));}else progress.Style=ProgressBarStyle.Marquee;
    string state=CompactInstaller.Text(item,"state");var parts=new List<string>();
    if(CompactInstaller.Text(item,"steps")!=""&&Convert.ToInt32(item["steps"])>0)parts.Add("组件 "+item["step"]+" / "+item["steps"]);
    if(CompactInstaller.Text(item,"assets")!=""&&Convert.ToInt32(item["assets"])>1)parts.Add("资源 "+item["asset"]+" / "+item["assets"]);
    if(percent!=null)parts.Add("当前阶段 "+percent+"%");
    if(item.ContainsKey("total")&&Convert.ToInt64(item["total"])>0)parts.Add(Bytes(Convert.ToInt64(item["bytes"]))+" / "+Bytes(Convert.ToInt64(item["total"])));
    if(state=="download"&&item.ContainsKey("speed"))parts.Add("下载速度 "+Bytes(Convert.ToDouble(item["speed"]))+"/秒");
    detail.Text=String.Join("   ·   ",parts)+ (state=="connecting"?"\n正在测试下载源的实际传输速度。":state=="verify"?"\n下载完成，正在验证 SHA-256。":state=="core"?"\n正在写入主程序文件。":state=="install"?"\n正在准备组件，请稍候。":"");
    if(state=="done"||state=="skipped"||state=="complete"){progress.Style=ProgressBarStyle.Blocks;progress.Value=100;}
  }
  async Task StartInstall(){
    if(Success){Close();return;}
    if(busy)return;busy=true;next.Enabled=false;back.Enabled=false;cancel.Enabled=false;scan.Enabled=false;folder.Enabled=false;browse.Enabled=false;toolChoices.Enabled=false;engineChoices.Enabled=false;progress.Style=ProgressBarStyle.Marquee;
    var ids=new List<string>();foreach(ComponentChoice choice in toolChoices.CheckedItems)if(!choice.Existing)ids.Add(CompactInstaller.Text(choice.Item,"id"));foreach(ComponentChoice choice in engineChoices.CheckedItems)if(!choice.Existing)ids.Add(CompactInstaller.Text(choice.Item,"id"));
    try{await CompactInstaller.Install(folder.Text,ids,true,text=>{if(IsHandleCreated)BeginInvoke(new Action(()=>ShowProgress(text)));},desktopShortcut.Checked,startMenuShortcut.Checked);Success=true;status.Text="安装完成。所选工具与快捷方式已配置。";progress.Value=100;next.Text="完成";next.Enabled=true;cancel.Enabled=true;}
    catch(Exception error){status.Text="安装未完成："+error.Message;MessageBox.Show(this,error.Message+"\n日志："+CompactInstaller.Log,"安装未完成",MessageBoxButtons.OK,MessageBoxIcon.Error);}
    finally{busy=false;progress.Style=ProgressBarStyle.Blocks;if(!Success){scan.Enabled=true;folder.Enabled=true;browse.Enabled=true;toolChoices.Enabled=true;engineChoices.Enabled=true;SetPage(page);}}
  }
  public void SelfTest(string output){
    testing=true;string root=folder.Text;var inventory=Task.Run(()=>CompactInstaller.Inventory(root)).GetAwaiter().GetResult();Populate(inventory);
    foreach(var list in new[]{toolChoices,engineChoices})for(int i=0;i<list.Items.Count;i++){var row=(ComponentChoice)list.Items[i];if(row.Existing){list.SetItemChecked(i,true);if(list.GetItemChecked(i))throw new Exception("已安装组件不应允许重复选择。");}}
    foreach(ComponentChoice item in toolChoices.CheckedItems)throw new Exception("可选工具默认必须全部不勾选。");
    foreach(ComponentChoice item in engineChoices.CheckedItems)throw new Exception("可选引擎默认必须全部不勾选。");
    for(int i=0;i<engineChoices.Items.Count;i++){var row=(ComponentChoice)engineChoices.Items[i];if(row.Existing||row.Item.ContainsKey("unavailableReason"))continue;engineChoices.SelectedIndex=i;engineChoices.SetItemChecked(i,true);if(!detail.Text.StartsWith(CompactInstaller.Text(row.Item,"name"))||!selectionSummary.Text.StartsWith("已选择 1 项"))throw new Exception("组件详情或选择数量不同步。");engineChoices.SetItemChecked(i,false);break;}
    status.Text="检测完成。已安装项会跳过；请手动勾选需要的新组件。";progress.Style=ProgressBarStyle.Blocks;SetPage(2);
    ShowInTaskbar=false;Opacity=0;Show();Application.DoEvents();using(var bitmap=new Bitmap(Width,Height)){DrawToBitmap(bitmap,new Rectangle(0,0,Width,Height));bitmap.Save(output,System.Drawing.Imaging.ImageFormat.Png);}Hide();
    CompactInstaller.Note("UI selection verified; compatible installed tools remain unselected");
  }
  public void ProgressSelfTest(string output){
    testing=true;Populate(new List<Dictionary<string,object>>());SetPage(2);
    ShowProgress(CompactInstaller.Json.Serialize(new{state="download",message="正在下载：ComfyUI 画图 / 视频引擎",path=@"F:\balast\engines\comfyui\downloads\ComfyUI.7z",percent=42,bytes=750780416L,total=1953377203L,speed=12582912,step=3,steps=7}));
    if(progress.Value!=42||!status.Text.Contains("正在下载")||!installPath.Text.Contains(@"F:\balast")||!detail.Text.Contains("12.0 MB/秒"))throw new Exception("实时进度界面验证失败。");
    ShowInTaskbar=false;Opacity=0;Show();Application.DoEvents();progress.Value=43;progress.Value=42;Application.DoEvents();using(var bitmap=new Bitmap(Width,Height)){DrawToBitmap(bitmap,new Rectangle(0,0,Width,Height));bitmap.Save(output,System.Drawing.Imaging.ImageFormat.Png);}Hide();
  }
}
public sealed class CompactSlice:Stream {
  readonly Stream source;readonly long start,length;long position;
  public CompactSlice(Stream stream,long offset,long size){source=stream;start=offset;length=size;}
  public override bool CanRead{get{return true;}}public override bool CanSeek{get{return true;}}public override bool CanWrite{get{return false;}}
  public override long Length{get{return length;}}public override long Position{get{return position;}set{Seek(value,SeekOrigin.Begin);}}
  public override int Read(byte[] buffer,int offset,int count){source.Position=start+position;int read=source.Read(buffer,offset,(int)Math.Min(count,length-position));position+=read;return read;}
  public override long Seek(long offset,SeekOrigin origin){long next=origin==SeekOrigin.Begin?offset:origin==SeekOrigin.Current?position+offset:length+offset;if(next<0||next>length)throw new IOException("Invalid payload seek");return position=next;}
  public override void Flush(){}public override void SetLength(long value){throw new NotSupportedException();}public override void Write(byte[] buffer,int offset,int count){throw new NotSupportedException();}
}
