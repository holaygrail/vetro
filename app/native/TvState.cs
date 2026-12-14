using System;
using System.Runtime.InteropServices;
class TvState {
 [DllImport("libcapi-media-sound-manager-tv.so.0",EntryPoint="sound_manager_get_master_volume")] static extern int Volume(out int value);
 [DllImport("libcapi-media-sound-manager-tv.so.0",EntryPoint="sound_manager_get_master_mute")] static extern int Mute(out int value);
 // Setter used by Samsung's Tizen.TV.Multimedia Audio.SoundManagerSetMasterVolume (same library).
 [DllImport("libcapi-media-sound-manager-tv.so.0",EntryPoint="sound_manager_set_tv_master_volume")] static extern int SetVolume(int value);
 [DllImport("libvconf.so.0",EntryPoint="vconf_get_int")] static extern int Source(string key,out int value);
 // TvState            -> {"volume":..,"muted":..,"sourceType":..}
 // TvState set <0-100> -> sets the master volume first, then the same JSON plus "set":<return code> (0 = ok)
 static int Main(string[] args){
  int setr=int.MinValue;
  if(args.Length>0){
   int nv;
   if(args.Length!=2||args[0]!="set"||!int.TryParse(args[1],out nv)||nv<0||nv>100){Console.WriteLine("{\"error\":\"usage: set <0-100>\"}");return 2;}
   try{setr=SetVolume(nv);}catch{setr=-1000;}
  }
  int v=0,m=0,s=0,vr=-1,mr=-1,sr=-1;
  try{vr=Volume(out v);}catch{}
  try{mr=Mute(out m);}catch{}
  try{sr=Source("memory/system/source_type",out s);}catch{}
  Console.WriteLine("{\"volume\":"+(vr==0&&v>=0&&v<=100?v.ToString():"null")+",\"muted\":"+(mr==0&&(m==0||m==1)?(m==1?"true":"false"):"null")+",\"sourceType\":"+(sr==0?s.ToString():"null")+(setr!=int.MinValue?",\"set\":"+setr:"")+"}");return 0;
 }
}
