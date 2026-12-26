using System;
using System.IO;
using System.IO.Compression;
using System.Diagnostics;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32;

// A ZIP64 payload avoids NSIS's single-file size limit. The signed NSIS client
// remains inside the payload; every appended byte is SHA-256 checked before use.
public static class FullInstaller {
  const string Magic="BASALT044ZIP64!!";
  static string log;
  static void Note(string message) { File.AppendAllText(log,DateTime.UtcNow.ToString("o")+" "+message+Environment.NewLine); }
  static string Hash(Stream stream) { using(var sha=SHA256.Create())return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-","").ToLowerInvariant(); }
  static string DiskPath(string path) { if(path.StartsWith(@"\\?\"))return path;return path.StartsWith(@"\\")?@"\\?\UNC\"+path.Substring(2):@"\\?\"+Path.GetFullPath(path); }
  static string Target(string root,string name) {
    if(name.IndexOf('\0')>=0||name.IndexOf(':')>=0||Path.IsPathRooted(name))throw new InvalidDataException("Unsafe payload path");
    string destination=Path.GetFullPath(Path.Combine(root,name.Replace('/',Path.DirectorySeparatorChar)));
    if(!destination.StartsWith(Path.GetFullPath(root).TrimEnd('\\')+"\\",StringComparison.OrdinalIgnoreCase))throw new InvalidDataException("Payload path escapes install directory");
    return destination;
  }
  static void Extract(ZipArchive zip,string prefix,string root) {
    foreach(var entry in zip.Entries) {
      if(!entry.FullName.StartsWith(prefix,StringComparison.Ordinal))continue;
      string name=entry.FullName.Substring(prefix.Length);if(name.Length==0)continue;
      string target=Target(root,name);
      if(entry.FullName.EndsWith("/")){Directory.CreateDirectory(DiskPath(target));continue;}
      Directory.CreateDirectory(DiskPath(Path.GetDirectoryName(target)));
      string temporary=target+".install-"+Guid.NewGuid().ToString("N");
      using(var input=entry.Open())using(var output=new FileStream(DiskPath(temporary),FileMode.CreateNew,FileAccess.Write))input.CopyTo(output,1024*1024);
      if(File.Exists(DiskPath(target)))File.Delete(DiskPath(target));File.Move(DiskPath(temporary),DiskPath(target));
    }
  }
  static int Run(string executable,string arguments,string cwd) {
    var start=new ProcessStartInfo(executable,arguments){UseShellExecute=false,CreateNoWindow=true,WindowStyle=ProcessWindowStyle.Hidden,WorkingDirectory=cwd};
    using(var process=Process.Start(start)){process.WaitForExit();return process.ExitCode;}
  }
  [STAThread] public static int Main(string[] args) {
    AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling",false);
    AppContext.SetSwitch("Switch.System.IO.BlockLongPaths",false);
    log=Path.Combine(Path.GetTempPath(),"Basalt-0.2.45-install.log");
    try {
      bool verify=false,verifyLayout=false,extractOnly=false,validateOnly=false,restart=false;
      string root=null;
      foreach(string argument in args) {
        if(argument.Equals("--verify-only",StringComparison.OrdinalIgnoreCase))verify=true;
        else if(argument.Equals("--verify-layout",StringComparison.OrdinalIgnoreCase))verifyLayout=true;
        else if(argument.Equals("--extract-only",StringComparison.OrdinalIgnoreCase))extractOnly=true;
        else if(argument.Equals("--validate-tools-only",StringComparison.OrdinalIgnoreCase))validateOnly=true;
        else if(argument.Equals("/R",StringComparison.OrdinalIgnoreCase))restart=true;
        else if(argument.StartsWith("/D=",StringComparison.OrdinalIgnoreCase))root=argument.Substring(3).Trim('"');
      }
      if(String.IsNullOrWhiteSpace(root))root=Registry.GetValue(@"HKEY_CURRENT_USER\Software\Basalt\Basalt","",null) as string;
      if(String.IsNullOrWhiteSpace(root))root=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"Programs","Basalt");
      root=Path.GetFullPath(root);
      if(root==Path.GetPathRoot(root)||root.IndexOfAny(new[]{'"','\r','\n'})>=0)throw new ArgumentException("Invalid installation root");
      Note("Starting root="+root);
      string self=Assembly.GetExecutingAssembly().Location;
      string sidecar=Path.ChangeExtension(self,".payload.bin");bool external=File.Exists(sidecar);
      using(var file=new FileStream(external?sidecar:self,FileMode.Open,FileAccess.Read,FileShare.Read)) {
        long offset=0,length=file.Length;string expectedHash;
        if(external) {
          using(var resource=Assembly.GetExecutingAssembly().GetManifestResourceStream("Basalt.Payload.sha256")) {
            if(resource==null)throw new InvalidDataException("Missing pinned payload digest");
            using(var text=new StreamReader(resource))expectedHash=text.ReadToEnd().Trim();
          }
        } else {
          if(file.Length<56)throw new InvalidDataException("Missing payload footer");
          file.Seek(-56,SeekOrigin.End);var reader=new BinaryReader(file,Encoding.UTF8,true);
          offset=reader.ReadInt64();byte[] expected=reader.ReadBytes(32);string magic=Encoding.ASCII.GetString(reader.ReadBytes(16));
          if(magic!=Magic||offset<1||offset>=file.Length-56)throw new InvalidDataException("Invalid payload footer");
          expectedHash=BitConverter.ToString(expected).Replace("-","").ToLowerInvariant();length=file.Length-offset-56;
        }
        using(var segment=new SliceStream(file,offset,length)) {
          string actual=Hash(segment);if(actual!=expectedHash)throw new InvalidDataException("Installer SHA-256 verification failed");
          Note("Payload integrity verified");if(verify)return 0;
          segment.Position=0;
          using(var zip=new ZipArchive(segment,ZipArchiveMode.Read,true)) {
            if(verifyLayout) {
              foreach(var entry in zip.Entries) {
                if(entry.FullName.StartsWith("app/")) { if(entry.FullName.Length>4)Target(root,entry.FullName.Substring(4)); }
                else if(entry.FullName.StartsWith("base/")) { if(entry.FullName.Length>5)Target(root,entry.FullName.Substring(5)); }
                else throw new InvalidDataException("Unknown payload directory");
              }
              foreach(string required in new[]{"base/Basalt-client-setup.exe","app/host/server/index.mjs","app/tools/python/3.11/python.exe","app/tools/powershell/7.6.6/pwsh.exe","app/tools/sculta/sculta-mcp.exe","app/tools/cuda/13.5.1/bin/nvcc.exe","app/tools/cuda/12.8.1/bin/nvcc.exe","app/tools/rust/toolchain/bin/rustc.exe","app/tools/offline/VisualStudio/BuildTools/vs_BuildTools.exe","app/tools/offline/VisualStudio/Community/vs_community.exe"}) {
                if(zip.GetEntry(required)==null)throw new InvalidDataException("Missing required component: "+required);
              }
              Note("ZIP64 layout verified: "+zip.Entries.Count+" entries");return 0;
            }
            if(extractOnly){Extract(zip,"app/",root);Note("Extraction finished");return 0;}
            string stage=Path.Combine(Path.GetTempPath(),"Basalt-044-"+Guid.NewGuid().ToString("N"));Directory.CreateDirectory(stage);
            Extract(zip,"base/",stage);
            string setup=Path.Combine(stage,"Basalt-client-setup.exe");
            if(!File.Exists(setup))throw new FileNotFoundException("Signed client installer is missing");
            int code=Run(setup,"/S /D="+root,stage);if(code!=0&&code!=3010)throw new Exception("Client installation failed: "+code);
            Note("Client installed");Extract(zip,"app/",root);Note("Private payload extracted");
            string powershell=Path.Combine(root,@"tools\powershell\7.6.6\pwsh.exe");
            string script=Path.Combine(root,@"tools\Install-PrivateTools.ps1");
            string arguments="-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \""+script+"\" -InstallRoot \""+root+"\""+(validateOnly?" -ValidateOnly":"");
            code=Run(powershell,arguments,root);if(code!=0)throw new Exception("Private tools installation failed: "+code);
            Note("All requested private tool installers completed");
            if(restart)Process.Start(new ProcessStartInfo(Path.Combine(root,"BasaltLauncher.exe")){UseShellExecute=true,WorkingDirectory=root});
          }
        }
      }
      return 0;
    } catch(Exception error) { try{Note(error.ToString());}catch{}return 1; }
  }
}
public sealed class SliceStream:Stream {
  readonly Stream inner;readonly long origin,length;long position;
  public SliceStream(Stream stream,long start,long size){inner=stream;origin=start;length=size;}
  public override bool CanRead{get{return true;}}public override bool CanSeek{get{return true;}}public override bool CanWrite{get{return false;}}
  public override long Length{get{return length;}}public override long Position{get{return position;}set{Seek(value,SeekOrigin.Begin);}}
  public override int Read(byte[] buffer,int offset,int count){inner.Position=origin+position;int read=inner.Read(buffer,offset,(int)Math.Min(count,length-position));position+=read;return read;}
  public override long Seek(long offset,SeekOrigin way){long next=way==SeekOrigin.Begin?offset:way==SeekOrigin.Current?position+offset:length+offset;if(next<0||next>length)throw new IOException("Payload seek outside bounds");position=next;return next;}
  public override void Flush(){}public override void SetLength(long value){throw new NotSupportedException();}public override void Write(byte[] buffer,int offset,int count){throw new NotSupportedException();}
}
