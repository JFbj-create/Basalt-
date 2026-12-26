using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public sealed class SetupProgress {
  public string Phase, Path, File;
  public long Bytes, Total;
  public double Speed;
  public int Percent { get { return Total>0?(int)Math.Min(100,Bytes*100.0/Total):0; } }
}
public static class InstallerOperations {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateDirectoryW(string name, IntPtr security);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern SafeFileHandle CreateFileW(string name,uint access,uint share,IntPtr security,uint creation,uint flags,IntPtr template);
  static string LongPath(string path){return path.StartsWith(@"\\?\")?path:path.StartsWith(@"\\")?@"\\?\UNC\"+path.Substring(2):@"\\?\"+path;}
  static void DirectoryTree(string path){
    string full=Path.GetFullPath(path);string current=Path.GetPathRoot(full);
    foreach(string part in full.Substring(current.Length).Split('\\')){if(part.Length==0)continue;current=current.TrimEnd('\\')+"\\"+part;if(!CreateDirectoryW(LongPath(current),IntPtr.Zero)&&Marshal.GetLastWin32Error()!=183)throw new IOException("无法创建目录："+current);}
  }
  static void MakeParents(string root,string relative){
    string current=root;
    string[] parts=relative.Split('/');
    for(int i=0;i<parts.Length-1;i++){current+="\\"+parts[i];if(!CreateDirectoryW(LongPath(current),IntPtr.Zero)&&Marshal.GetLastWin32Error()!=183)throw new IOException("无法创建目录："+current);}
  }
  static void Emit(Action<SetupProgress> report,string phase,string path,string file,long bytes,long total,double speed){if(report!=null)report(new SetupProgress{Phase=phase,Path=path,File=file,Bytes=bytes,Total=total,Speed=speed});}
  public static void ExtractZip(string archive,string destination,bool stripRoot,bool skipDocs,string displayRoot,Action<SetupProgress> report){
    destination=Path.GetFullPath(destination).TrimEnd('\\');DirectoryTree(destination);
    using(var zip=ZipFile.OpenRead(archive)){
      var names=new HashSet<string>(StringComparer.OrdinalIgnoreCase);var selected=new List<KeyValuePair<ZipArchiveEntry,string>>();
      string prefix=null;long total=0;
      foreach(var entry in zip.Entries){
        string name=entry.FullName.Replace('\\','/');
        if(name.StartsWith("/")||name.IndexOfAny(new[]{':','\0','<','>','"','|','?','*'})>=0||((entry.ExternalAttributes>>16)&61440)==40960)throw new InvalidDataException("Unsafe ZIP entry.");
        foreach(string part in name.TrimEnd('/').Split('/')){if(part=="..")throw new InvalidDataException("Unsafe ZIP entry.");if(part=="."||part.Length==0||part.EndsWith(".")||part.EndsWith(" ")||Regex.IsMatch(part,@"^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)",RegexOptions.IgnoreCase))throw new InvalidDataException("Unsafe Windows archive name.");}
        if(stripRoot){int at=name.IndexOf('/');if(at<0)throw new InvalidDataException("Archive root directory is missing.");string top=name.Substring(0,at+1);if(prefix==null)prefix=top;if(prefix!=top)throw new InvalidDataException("Mixed archive roots.");name=name.Substring(at+1);}
        if(name.Length==0)continue;
        if(!names.Add(name.TrimEnd('/')))throw new InvalidDataException("Archive path collision or traversal.");
        if(skipDocs&&Regex.IsMatch(name,@"^(doc|docs|samples|extras)/",RegexOptions.IgnoreCase))continue;
        total+=entry.Length;if(total>16L*1024*1024*1024)throw new InvalidDataException("Archive expansion limit exceeded.");
        selected.Add(new KeyValuePair<ZipArchiveEntry,string>(entry,name));
      }
      long done=0;var clock=Stopwatch.StartNew();long last=0;byte[] buffer=new byte[1024*1024];
      foreach(var item in selected){
        string name=item.Value;var entry=item.Key;if(name.EndsWith("/"))continue;
        MakeParents(destination,name);string target=destination+"\\"+name.Replace('/','\\');
        using(var handle=CreateFileW(LongPath(target),0x40000000,0,IntPtr.Zero,2,0x80,IntPtr.Zero)){
          if(handle.IsInvalid)throw new IOException("无法写入组件文件："+target+"，Windows 错误 "+Marshal.GetLastWin32Error());
          using(var output=new FileStream(handle,FileAccess.Write,1024*1024))using(var input=entry.Open()){
            for(int read;(read=input.Read(buffer,0,buffer.Length))>0;){output.Write(buffer,0,read);done+=read;if(clock.ElapsedMilliseconds-last>=150){Emit(report,"extract",displayRoot+"\\"+name.Replace('/','\\'),name,done,total,done/Math.Max(.001,clock.Elapsed.TotalSeconds));last=clock.ElapsedMilliseconds;}}
          }
        }
      }
      Emit(report,"extract",displayRoot,Path.GetFileName(archive),total,total,0);
    }
  }
  static string Quote(string value){return "\""+value.Replace("\"","\\\"")+"\"";}
  static Process Curl(IEnumerable<string> arguments){
    var words=new List<string>();foreach(string arg in arguments)words.Add(Quote(arg));
    var p=new Process{StartInfo=new ProcessStartInfo(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System),"curl.exe"),String.Join(" ",words)){UseShellExecute=false,CreateNoWindow=true,RedirectStandardError=true,RedirectStandardOutput=true,StandardErrorEncoding=Encoding.UTF8,StandardOutputEncoding=Encoding.UTF8}};
    p.Start();return p;
  }
  static long Size(string file){try{return new FileInfo(file).Length;}catch{return 0;}}
  sealed class Probe {public string Url,File,Header;public Process Process;}
  public static void Download(string[] urls,string candidate,long size,Action<SetupProgress> report){
    Directory.CreateDirectory(Path.GetDirectoryName(candidate));
    var probes=new List<Probe>();string chosen=null;bool ranged=false;var clock=Stopwatch.StartNew();
    try{
      // Race a real data sample, rather than choosing a fast one-byte response
      // from a mirror that may have very little sustained download bandwidth.
      long sample=urls.Length>1&&size>=8*1024*1024?262144:1;
      foreach(string url in urls){string id=candidate+".probe-"+Guid.NewGuid().ToString("N");var probe=new Probe{Url=url,File=id,Header=id+".headers"};probe.Process=Curl(new[]{"--fail","--location","--silent","--show-error","--connect-timeout","4","--max-time","8","--range","0-"+(sample-1),"--max-filesize","1048576","--dump-header",probe.Header,"--output",probe.File,url});probes.Add(probe);}
      while(clock.ElapsedMilliseconds<11000&&chosen==null){
        bool running=false;
        foreach(var probe in probes){
          if(!probe.Process.HasExited){running=true;continue;}
          if(probe.Process.ExitCode==0&&Size(probe.File)==sample){string headers=File.ReadAllText(probe.Header);var range=Regex.Match(headers,@"(?im)^content-range:\s*bytes\s+0-"+(sample-1)+@"/(\d+)");if(range.Success&&(size<=0||Int64.Parse(range.Groups[1].Value)==size)){chosen=probe.Url;ranged=true;if(size<=0)size=Int64.Parse(range.Groups[1].Value);break;}}
        }
        Emit(report,"connecting",candidate,Path.GetFileName(candidate),0,size,0);
        if(!running)break;Thread.Sleep(150);
      }
      if(chosen==null)chosen=urls[0];
    }finally{foreach(var probe in probes){try{if(!probe.Process.HasExited)probe.Process.Kill();probe.Process.WaitForExit();}catch{}probe.Process.Dispose();try{File.Delete(probe.File);File.Delete(probe.Header);}catch{}}}
    int count=ranged&&size>=8*1024*1024?4:1;
    Exception failure=null;
    // Try the fastest responding source first, then the remaining pinned-hash
    // sources. Partial ranges persist across attempts and restarts.
    var ordered=new List<string>{chosen};foreach(string url in urls)if(url!=chosen)ordered.Add(url);
    if(ranged){DownloadRanges(ordered,candidate,size,report);return;}
    foreach(string url in ordered){
      var processes=new List<Process>();var errors=new List<System.Threading.Tasks.Task<string>>();var parts=new List<string>();var lengths=new List<long>();
      try{
        long initial=0;
        for(int i=0;i<count;i++){
          long first=size>0?size*i/count:0,last=size>0?size*(i+1)/count-1:0,expected=size>0?last-first+1:0;string part=candidate+".segment-"+count+"-"+i;long have=Size(part);
          if(expected>0&&have>expected){File.Delete(part);have=0;}
          string savedTail=part+".tail";
          if(Size(savedTail)>0){
            if(ranged&&expected>0&&have+Size(savedTail)<=expected){using(var savedOutput=new FileStream(part,FileMode.Append,FileAccess.Write))using(var savedInput=File.OpenRead(savedTail))savedInput.CopyTo(savedOutput);have=Size(part);}
            File.Delete(savedTail);
          }
          parts.Add(part);lengths.Add(expected);initial+=have;
          if(expected>0&&have==expected){processes.Add(null);errors.Add(null);continue;}
          var args=new List<string>{"--fail","--location","--silent","--show-error","--connect-timeout","8","--speed-time","20","--speed-limit","8192","--retry","1","--max-time","7200","--output",part};
          // curl resume validates Content-Range. Each bounded segment is fetched
          // to a separate tail before append, avoiding Range/continue conflicts.
          string output=part+".tail";args[args.Count-1]=output;
          if(ranged&&size>0){args.Add("--range");args.Add((first+have).ToString(CultureInfo.InvariantCulture)+"-"+last.ToString(CultureInfo.InvariantCulture));}
          else if(have>0){File.Delete(part);initial-=have;have=0;}
          args.Add(url);var p=Curl(args);processes.Add(p);errors.Add(p.StandardError.ReadToEndAsync());
        }
        var transfer=Stopwatch.StartNew();long tick=0;
        while(true){
          bool running=false;long bytes=0;
          for(int i=0;i<parts.Count;i++){bytes+=Size(parts[i])+Size(parts[i]+".tail");var p=processes[i];if(p!=null&&!p.HasExited)running=true;}
          if(transfer.ElapsedMilliseconds-tick>=200||!running){Emit(report,"download",candidate,Path.GetFileName(candidate),bytes,size,Math.Max(0,bytes-initial)/Math.Max(.001,transfer.Elapsed.TotalSeconds));tick=transfer.ElapsedMilliseconds;}
          if(!running)break;Thread.Sleep(100);
        }
        Exception transferFailure=null;
        for(int i=0;i<parts.Count;i++){
          var p=processes[i];if(p==null)continue;
          string tail=parts[i]+".tail";long tailSize=Size(tail),have=Size(parts[i]);
          if(lengths[i]>0&&have+tailSize>lengths[i]){File.Delete(tail);transferFailure=new IOException("下载源未按要求返回分段数据。");continue;}
          if(tailSize>0){using(var output=new FileStream(parts[i],FileMode.Append,FileAccess.Write))using(var input=File.OpenRead(tail))input.CopyTo(output);File.Delete(tail);}
          if(p.ExitCode!=0)transferFailure=new IOException("下载失败："+errors[i].Result.Trim());
          if(lengths[i]>0&&Size(parts[i])!=lengths[i])transferFailure=new IOException("分段下载长度不完整。");
        }
        if(transferFailure!=null)throw transferFailure;
        using(var output=File.Create(candidate+".part"))foreach(string part in parts)using(var input=File.OpenRead(part))input.CopyTo(output);
        Emit(report,"verify",candidate,Path.GetFileName(candidate),size,size,0);return;
      }catch(Exception error){failure=error;}
      finally{foreach(var p in processes)if(p!=null){try{if(!p.HasExited)p.Kill();p.WaitForExit();}catch{}p.Dispose();}}
    }
    throw new IOException("所有下载源均未完成："+Path.GetFileName(candidate),failure);
  }
  static bool ValidRange(string header,long first,long last,long size){
    if(!File.Exists(header))return false;
    var ranges=Regex.Matches(File.ReadAllText(header),@"(?im)^content-range:\s*bytes\s+(\d+)-(\d+)/(\d+)\s*$");
    if(ranges.Count==0)return false;var range=ranges[ranges.Count-1];
    return Int64.Parse(range.Groups[1].Value)==first&&Int64.Parse(range.Groups[2].Value)==last&&Int64.Parse(range.Groups[3].Value)==size;
  }
  static void DownloadRanges(List<string> urls,string candidate,long size,Action<SetupProgress> report){
    int count=size>=256L*1024*1024?12:size>=32L*1024*1024?8:size>=8L*1024*1024?4:1;
    // Retain the old segment layout when resuming an earlier installer download.
    foreach(int previous in new[]{12,8,4,1})if(Directory.GetFiles(Path.GetDirectoryName(candidate),Path.GetFileName(candidate)+".segment-"+previous+"-*").Length>0){count=previous;break;}
    var tasks=new List<System.Threading.Tasks.Task>();var parts=new List<string>();var bytes=new long[count];long initialBytes=0;
    for(int i=0;i<count;i++){
      int index=i;long first=size*i/count,last=size*(i+1)/count-1;string part=candidate+".segment-"+count+"-"+i;parts.Add(part);
      bytes[i]=Math.Min(last-first+1,Size(part)+Size(part+".tail"));initialBytes+=bytes[i];
      tasks.Add(System.Threading.Tasks.Task.Factory.StartNew(()=>{
        long expected=last-first+1;string tail=part+".tail",header=part+".headers";
        if(Size(part)>expected)File.Delete(part);
        // Older releases did not persist response headers; the full asset is
        // still verified against its pinned SHA-256 before installation.
        if(Size(tail)>0){if(Size(part)+Size(tail)<=expected&&(!File.Exists(header)||ValidRange(header,first+Size(part),last,size)))using(var output=File.Open(part,FileMode.Append,FileAccess.Write))using(var input=File.OpenRead(tail))input.CopyTo(output);File.Delete(tail);}
        Exception failure=null;
        for(int attempt=0;attempt<urls.Count*2&&Size(part)<expected;attempt++){
          long have=Size(part),start=first+have;Interlocked.Exchange(ref bytes[index],have);
          try{
            using(var process=Curl(new[]{"--fail","--location","--silent","--show-error","--connect-timeout","6","--speed-time","8","--speed-limit","8192","--max-time","7200","--range",start+"-"+last,"--dump-header",header,"--output",tail,urls[attempt%urls.Count]})){
              var errors=process.StandardError.ReadToEndAsync();var clock=Stopwatch.StartNew();long tick=0,mark=0;
              try{while(!process.WaitForExit(100)){
                long received=Size(tail);Interlocked.Exchange(ref bytes[index],Math.Min(expected,have+received));
                if(clock.ElapsedMilliseconds-tick>=8000){long delta=received-mark;mark=received;tick=clock.ElapsedMilliseconds;if(delta<65536&&urls.Count>1){process.Kill();break;}}
              }process.WaitForExit();
              bool valid=ValidRange(header,start,last,size);long length=Size(tail);
              if(valid&&length>0&&have+length<=expected){using(var output=File.Open(part,FileMode.Append,FileAccess.Write))using(var input=File.OpenRead(tail))input.CopyTo(output);}
              if(File.Exists(tail))File.Delete(tail);
              if(!valid)throw new IOException("下载源返回的分段范围不匹配。");
              if(Size(part)<expected)throw new IOException("分段下载未完成："+errors.Result.Trim());
              }finally{try{if(!process.HasExited)process.Kill();process.WaitForExit();}catch{}}
            }
          }catch(Exception error){failure=error;}
        }
        Interlocked.Exchange(ref bytes[index],Size(part));
        if(Size(part)!=expected)throw new IOException("分段下载失败，已保留进度。",failure);
      },System.Threading.CancellationToken.None,System.Threading.Tasks.TaskCreationOptions.LongRunning,System.Threading.Tasks.TaskScheduler.Default));
    }
    long previousBytes=initialBytes;double speed=0;var timer=Stopwatch.StartNew();long previousTime=0;
    while(true){
      long done=0;for(int i=0;i<bytes.Length;i++)done+=Interlocked.Read(ref bytes[i]);bool finished=tasks.TrueForAll(t=>t.IsCompleted);
      long elapsed=timer.ElapsedMilliseconds;if(elapsed-previousTime>=1000){speed=Math.Max(0,done-previousBytes)/Math.Max(.001,(elapsed-previousTime)/1000.0);previousBytes=done;previousTime=elapsed;}
      Emit(report,"download",candidate,Path.GetFileName(candidate),done,size,speed);
      if(finished)break;Thread.Sleep(200);
    }
    try{System.Threading.Tasks.Task.WaitAll(tasks.ToArray());}catch(AggregateException error){throw new IOException("下载未完成，可重新安装后继续下载。",error.Flatten().InnerExceptions[0]);}
    Emit(report,"assemble",candidate,Path.GetFileName(candidate),0,size,0);
    long copied=0;using(var output=File.Create(candidate+".part"))foreach(string part in parts)using(var input=File.OpenRead(part)){
      byte[] buffer=new byte[4*1024*1024];for(int n;(n=input.Read(buffer,0,buffer.Length))>0;){output.Write(buffer,0,n);copied+=n;Emit(report,"assemble",candidate,Path.GetFileName(candidate),copied,size,0);}
    }
    Emit(report,"verify",candidate,Path.GetFileName(candidate),size,size,0);
  }
  public static void ClearSegments(string candidate){foreach(string part in Directory.GetFiles(Path.GetDirectoryName(candidate),Path.GetFileName(candidate)+".segment-*"))File.Delete(part);}
}
