const { execFile } = require('child_process');
const path = require('path');

const probe = Buffer.from(String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class RecordingHeadphones {
    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    private class EnumeratorClass { }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IDevices {
        void EnumAudioEndpoints(int flow, uint mask, out IDeviceList list);
        [PreserveSig] int GetDefaultAudioEndpoint(int flow, int role, out IDevice device);
    }

    [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IDeviceList {
        void GetCount(out uint count);
        void Item(uint index, out IDevice device);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IDevice {
        void Activate();
        void OpenPropertyStore(int mode, out IProperties props);
        void GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
    }

    [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IProperties {
        void GetCount();
        void GetAt();
        void GetValue(ref PropertyKey key, out PropVariant value);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PropertyKey {
        public Guid Format;
        public uint Id;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PropVariant {
        public ushort Type;
        private ushort reserved1, reserved2, reserved3;
        public IntPtr Data;
        private IntPtr unionPadding;
    }

    [DllImport("ole32.dll")]
    private static extern int PropVariantClear(ref PropVariant value);

    private static readonly PropertyKey FormFactor = new PropertyKey {
        Format = new Guid("1DA5D803-D492-4EDD-8C23-E0C0FFEE7F0E"), Id = 0
    };
    private static readonly PropertyKey FriendlyName = new PropertyKey {
        Format = new Guid("A45C254E-DF1C-4EFD-8020-67D146A850E0"), Id = 14
    };

    public static string Find() {
        IDevices devices = (IDevices)new EnumeratorClass();
        IDeviceList list;
        devices.EnumAudioEndpoints(0, 1, out list);
        uint count;
        list.GetCount(out count);
        var headphones = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        for (uint i = 0; i < count; ++i) {
            IDevice device;
            list.Item(i, out device);
            IProperties props;
            device.OpenPropertyStore(0, out props);
            var key = FormFactor;
            PropVariant value;
            props.GetValue(ref key, out value);
            int form;
            try { form = value.Type == 19 ? (int)(value.Data.ToInt64() & 0xFFFFFFFFL) : -1; }
            finally { PropVariantClear(ref value); }
            if (form != 3 && form != 5) continue;

            key = FriendlyName;
            props.GetValue(ref key, out value);
            string label;
            try { label = value.Type == 31 ? Marshal.PtrToStringUni(value.Data) : null; }
            finally { PropVariantClear(ref value); }
            if (String.IsNullOrEmpty(label)) throw new InvalidOperationException("Headphone has no name.");
            string id;
            device.GetId(out id);
            headphones.Add(id, label);
        }

        if (headphones.Count == 0) return "";
        if (headphones.Count == 1) return new List<string>(headphones.Values)[0];
        foreach (int role in new int[] { 1, 2 }) {
            IDevice device;
            int hr = devices.GetDefaultAudioEndpoint(0, role, out device);
            if (hr == unchecked((int)0x80070490)) continue;
            Marshal.ThrowExceptionForHR(hr);
            string id, label;
            device.GetId(out id);
            if (headphones.TryGetValue(id, out label)) return label;
        }
        throw new InvalidOperationException("Windows has no preferred headset.");
    }
}
'@
[Console]::Write('headset:' + [RecordingHeadphones]::Find())
`, 'utf16le').toString('base64');

let pendingProbe;

// 2026-12-19: The jack can be active even when Windows leaves media on speakers.
// Read Core Audio's headphone class instead of guessing from localized names.
function getRecordingHeadphones() {
  if (!pendingProbe) {
    pendingProbe = new Promise((resolve, reject) => {
      const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      execFile(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', probe], {
        windowsHide: true,
        timeout: 5000,
        maxBuffer: 32768
      }, (error, stdout) => {
        if (error || !stdout.startsWith('headset:')) {
          reject(new Error('Windows headset probe failed', { cause: error }));
        } else {
          resolve(stdout.slice('headset:'.length));
        }
      });
    }).finally(() => { pendingProbe = null; });
  }
  return pendingProbe;
}

module.exports = { getRecordingHeadphones };
