// ============================================================================
// Perintah "Gabungkan di PDF Studio Pro" untuk menu klik kanan Windows.
//
// Perintah biasa di registry menjalankan aplikasi sekali untuk SETIAP file. Program kecil ini menerima semua
// file yang dipilih sekaligus, menuliskannya ke satu daftar, lalu membuka aplikasi sekali saja.
// Ia berjalan di prosesnya sendiri, bukan di dalam Explorer, jadi tidak bisa membuat Explorer macet atau
// mengunci file saat aplikasi diperbarui. Windows menjalankannya lewat COM, dari dua tempat:
//   - menu lama ("Show more options", dan Windows 10): registry → DelegateExecute → IExecuteCommand
//   - menu utama Windows 11: paket identitas (AppxManifest.xml) → IExplorerCommand
//
// Dikompilasi oleh build/menu/build.js dengan compiler C# bawaan Windows (C# 5).
// ============================================================================
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

[assembly: AssemblyTitle("PDF Studio Pro")]
[assembly: AssemblyProduct("PDF Studio Pro")]
[assembly: AssemblyDescription("Perintah klik kanan PDF Studio Pro")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: ComVisible(false)]

namespace PdfStudioMenu
{
    // ---- Antarmuka shell; urutan anggotanya harus persis seperti di shobjidl_core.h ----
    [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellItem
    {
        void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
        void GetParent(out IShellItem ppsi);
        void GetDisplayName(uint sigdnName, out IntPtr ppszName);
        void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
        void Compare(IShellItem psi, uint hint, out int piOrder);
    }

    [ComImport, Guid("B63EA76D-1F85-456F-A19C-48159EFA858B"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellItemArray
    {
        void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
        void GetPropertyStore(int flags, ref Guid riid, out IntPtr ppv);
        void GetPropertyDescriptionList(IntPtr keyType, ref Guid riid, out IntPtr ppv);
        void GetAttributes(int attribFlags, uint sfgaoMask, out uint psfgaoAttribs);
        void GetCount(out uint pdwNumItems);
        void GetItemAt(uint dwIndex, out IShellItem ppsi);
        void EnumItems(out IntPtr ppenumShellItems);
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X; public int Y; }

    [ComImport, Guid("7F9185B0-CB92-43C5-80A9-92277A4F7B54"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IExecuteCommand
    {
        void SetKeyState(uint grfKeyState);
        void SetParameters([MarshalAs(UnmanagedType.LPWStr)] string pszParameters);
        void SetPosition(POINT pt);
        void SetShowWindow(int nShow);
        void SetNoShowUI([MarshalAs(UnmanagedType.Bool)] bool fNoShowUI);
        void SetDirectory([MarshalAs(UnmanagedType.LPWStr)] string pszDirectory);
        void Execute();
    }

    [ComImport, Guid("1C9CD5BB-98E9-4491-A60F-31AACC72B83C"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IObjectWithSelection
    {
        void SetSelection(IShellItemArray psia);
        [PreserveSig] int GetSelection(ref Guid riid, out IntPtr ppv);
    }

    [ComImport, Guid("A08CE4D0-FA25-44AB-B57C-C7B1C323E0B9"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IExplorerCommand
    {
        [PreserveSig] int GetTitle(IShellItemArray items, [MarshalAs(UnmanagedType.LPWStr)] out string name);
        [PreserveSig] int GetIcon(IShellItemArray items, [MarshalAs(UnmanagedType.LPWStr)] out string icon);
        [PreserveSig] int GetToolTip(IShellItemArray items, [MarshalAs(UnmanagedType.LPWStr)] out string tip);
        [PreserveSig] int GetCanonicalName(out Guid name);
        [PreserveSig] int GetState(IShellItemArray items, [MarshalAs(UnmanagedType.Bool)] bool okToBeSlow, out uint state);
        [PreserveSig] int Invoke(IShellItemArray items, IntPtr bindContext);
        [PreserveSig] int GetFlags(out uint flags);
        [PreserveSig] int EnumSubCommands(out IntPtr commands);
    }

    [ComVisible(true), Guid(Program.ClassId), ClassInterface(ClassInterfaceType.None)]
    public class CombineCommand : IExecuteCommand, IObjectWithSelection, IExplorerCommand
    {
        const int S_OK = 0;
        const int E_NOTIMPL = unchecked((int)0x80004001);
        const int E_NOINTERFACE = unchecked((int)0x80004002);
        const uint ECS_ENABLED = 0, ECS_HIDDEN = 2;

        IShellItemArray selection;

        // Objek baru dihapus .NET setelah Windows melepasnya, jadi hitungan ini menunjukkan apakah menunya masih dipakai.
        public CombineCommand() { Interlocked.Increment(ref Program.InUse); Program.Touch(); }
        ~CombineCommand() { Interlocked.Decrement(ref Program.InUse); Program.Touch(); }

        // ---- Menu lama ----
        void IObjectWithSelection.SetSelection(IShellItemArray psia) { Program.Touch(); selection = psia; }

        int IObjectWithSelection.GetSelection(ref Guid riid, out IntPtr ppv)
        {
            ppv = IntPtr.Zero;
            if (selection == null) return E_NOINTERFACE;
            IntPtr unknown = Marshal.GetIUnknownForObject(selection);
            try { return Marshal.QueryInterface(unknown, ref riid, out ppv); }
            finally { Marshal.Release(unknown); }
        }

        void IExecuteCommand.SetKeyState(uint grfKeyState) { }
        void IExecuteCommand.SetParameters(string pszParameters) { }
        void IExecuteCommand.SetPosition(POINT pt) { }
        void IExecuteCommand.SetShowWindow(int nShow) { }
        void IExecuteCommand.SetNoShowUI(bool fNoShowUI) { }
        void IExecuteCommand.SetDirectory(string pszDirectory) { }
        void IExecuteCommand.Execute() { Program.Open(Program.PathsOf(selection)); }

        // ---- Menu utama Windows 11 ----
        int IExplorerCommand.GetTitle(IShellItemArray items, out string name) { Program.Touch(); name = Program.Title; return S_OK; }
        int IExplorerCommand.GetIcon(IShellItemArray items, out string icon) { icon = Program.App + ",0"; return S_OK; }
        int IExplorerCommand.GetToolTip(IShellItemArray items, out string tip) { tip = null; return E_NOTIMPL; }
        int IExplorerCommand.GetCanonicalName(out Guid name) { name = new Guid(Program.ClassId); return S_OK; }
        int IExplorerCommand.GetState(IShellItemArray items, bool okToBeSlow, out uint state)
        {
            state = File.Exists(Program.App) ? ECS_ENABLED : ECS_HIDDEN;
            return S_OK;
        }
        int IExplorerCommand.Invoke(IShellItemArray items, IntPtr bindContext) { Program.Open(Program.PathsOf(items)); return S_OK; }
        int IExplorerCommand.GetFlags(out uint flags) { flags = 0; return S_OK; }
        int IExplorerCommand.EnumSubCommands(out IntPtr commands) { commands = IntPtr.Zero; return E_NOTIMPL; }
    }

    static class Program
    {
        public const string ClassId = "8C5B3E1A-6F0D-4B7E-9C52-3D1F7A2E9B64";
        public const string Title = "Gabungkan di PDF Studio Pro";
        const uint SIGDN_FILESYSPATH = 0x80058000;
        const int IDLE_MS = 3000; // menu berikutnya biasanya menyusul sebentar lagi

        public static int InUse;
        static int lastUse = Environment.TickCount;

        [DllImport("user32.dll")] static extern bool AllowSetForegroundWindow(int processId);

        public static void Touch() { lastUse = Environment.TickCount; }

        /// <summary>Aplikasinya: dua folder di atas resources\menu. PDFPRO_MENU_APP hanya untuk uji.</summary>
        public static string App
        {
            get
            {
                string test = Environment.GetEnvironmentVariable("PDFPRO_MENU_APP");
                if (!String.IsNullOrEmpty(test)) return test;
                string here = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
                return Path.GetFullPath(Path.Combine(here, "..", "..", "PDF Studio Pro.exe"));
            }
        }

        public static List<string> PathsOf(IShellItemArray items)
        {
            var paths = new List<string>();
            if (items == null) return paths;
            uint count;
            items.GetCount(out count);
            for (uint i = 0; i < count; i++)
            {
                IShellItem item;
                items.GetItemAt(i, out item);
                IntPtr name = IntPtr.Zero;
                try
                {
                    item.GetDisplayName(SIGDN_FILESYSPATH, out name);
                    paths.Add(Marshal.PtrToStringUni(name));
                }
                catch (COMException) { } // butir tanpa file sungguhan, misalnya isi ZIP
                catch (ArgumentException) { }
                finally
                {
                    Marshal.FreeCoTaskMem(name);
                    Marshal.ReleaseComObject(item);
                }
            }
            return paths;
        }

        /// <summary>Baris perintah Windows terbatas 32 ribu huruf, jadi daftarnya dikirim lewat file. Aplikasi menghapusnya setelah dibaca.</summary>
        public static void Open(List<string> paths)
        {
            Touch();
            if (paths.Count == 0) return;
            string list = Path.Combine(Path.GetTempPath(), "pdfpro-gabung-" + Guid.NewGuid().ToString("N") + ".txt");
            File.WriteAllLines(list, paths, new UTF8Encoding(false));
            AllowSetForegroundWindow(-1);
            var start = new ProcessStartInfo(App, "\"--gabungkan=" + list + "\"");
            start.UseShellExecute = false;
            start.WorkingDirectory = Path.GetDirectoryName(App);
            start.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
            using (Process.Start(start)) { }
        }

        [MTAThread]
        static int Main(string[] args)
        {
            var services = new RegistrationServices();
            int cookie = services.RegisterTypeForComClients(typeof(CombineCommand), RegistrationClassContext.LocalServer, RegistrationConnectionType.MultipleUse);
            // Selama menunya terbuka Explorer memegang perintah ini; berhenti di tengahnya membuat klik tidak berbuah apa-apa.
            while (true)
            {
                Thread.Sleep(250);
                if (unchecked(Environment.TickCount - lastUse) < IDLE_MS) continue;
                GC.Collect();
                GC.WaitForPendingFinalizers();
                if (InUse == 0 && unchecked(Environment.TickCount - lastUse) >= IDLE_MS) break;
                Thread.Sleep(750);
            }
            services.UnregisterTypeForComClients(cookie);
            return 0;
        }
    }
}
