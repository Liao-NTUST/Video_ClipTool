"""Windows 的原生另存新檔視窗與完成影片的發佈。"""

import base64
import json
import os
import re
import stat
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Optional, Tuple


# A separate STA process gives the shell dialog its own message loop and lets
# the multithreaded HTTP service continue responding while the user browses.
_PICKER_SCRIPT = r"""
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
[Windows.Forms.Application]::EnableVisualStyles()
$owner = New-Object Windows.Forms.Form
$dialog = New-Object Windows.Forms.SaveFileDialog
try {
    $owner.Text = '映剪工作室'
    $owner.ShowInTaskbar = $false
    $owner.FormBorderStyle = 'None'
    $owner.StartPosition = 'CenterScreen'
    $owner.Width = 1
    $owner.Height = 1
    $owner.Opacity = 0
    $owner.TopMost = $true
    $owner.Show()
    $owner.Activate()

    $dialog.Title = '另存剪輯影片'
    $dialog.Filter = 'MP4 影片 (*.mp4)|*.mp4'
    $dialog.DefaultExt = 'mp4'
    $dialog.AddExtension = $true
    $dialog.CheckPathExists = $true
    $dialog.OverwritePrompt = $true
    $dialog.RestoreDirectory = $true
    $dialog.FileName = $env:YINGJIAN_SUGGESTED_FILENAME
    $selection = @{}
    $dialog.add_FileOk({
        param($sender, $eventArgs)
        if ([IO.Path]::GetExtension($sender.FileName) -ine '.mp4') {
            $eventArgs.Cancel = $true
            [void][Windows.Forms.MessageBox]::Show(
                '請使用 .mp4 副檔名儲存這支影片。', '影片檔名',
                [Windows.Forms.MessageBoxButtons]::OK, [Windows.Forms.MessageBoxIcon]::Information)
            return
        }
        $file = [IO.FileInfo]::new($sender.FileName)
        $selection.path = $sender.FileName
        $selection.existed = $file.Exists
        if ($file.Exists) {
            $selection.size = $file.Length
            $selection.fileTime = $file.LastWriteTimeUtc.ToFileTimeUtc()
        }
    })
    if ($dialog.ShowDialog($owner) -eq [Windows.Forms.DialogResult]::OK) {
        [Console]::Write((ConvertTo-Json -InputObject $selection -Compress))
    }
} finally {
    $dialog.Dispose()
    $owner.Dispose()
}
"""


@dataclass(frozen=True)
class SaveTarget:
    path: Path
    previous: Optional[Tuple[int, int, int, int]]


def _snapshot(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode):
        raise ValueError("請選擇一般 MP4 檔案作為儲存目標。")
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns


def choose_destination(default_name):
    """Return the user's destination and its identity, or None on cancel."""
    stem = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", Path(default_name).stem)
    # Leave room for the extension even when the source name contains emoji.
    stem = stem.encode("utf-16-le")[:480].decode("utf-16-le", errors="ignore").rstrip(" .")
    environment = os.environ.copy()
    environment["YINGJIAN_SUGGESTED_FILENAME"] = (stem or "剪輯影片") + ".mp4"
    powershell = Path(os.environ["SYSTEMROOT"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
    script = base64.b64encode(_PICKER_SCRIPT.encode("utf-16-le")).decode("ascii")
    try:
        result = subprocess.run(
            [str(powershell), "-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", script],
            env=environment, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            encoding="utf-8", errors="replace", creationflags=subprocess.CREATE_NO_WINDOW,
        )
    except OSError as error:
        raise RuntimeError("無法啟動 Windows 儲存視窗，請再次嘗試匯出。") from error
    if result.returncode:
        raise RuntimeError("無法開啟 Windows 儲存視窗，請再次嘗試匯出。")
    if not result.stdout:
        return None
    selection = json.loads(result.stdout)
    path = Path(selection["path"])
    if not path.is_absolute() or path.suffix.lower() != ".mp4":
        raise ValueError("請選擇要儲存 MP4 影片的位置。")
    previous = _snapshot(path)
    if selection["existed"]:
        # FILETIME counts 100 ns intervals since 1601-01-01 UTC.
        modified_ns = (selection["fileTime"] - 116_444_736_000_000_000) * 100
        if previous is None or previous[2:] != (selection["size"], modified_ns):
            raise ValueError("選擇的檔案已變更，請重新確認儲存位置。")
    elif previous is not None:
        raise ValueError("此位置剛出現同名檔案，請重新確認儲存名稱。")
    return SaveTarget(path, previous)


def save_video(export_path, target):
    """Atomically publish an encoded file staged on the destination volume."""
    if _snapshot(target.path) != target.previous:
        raise ValueError("同名檔案在匯出期間已變更。請重新選擇儲存名稱或位置。")
    if target.previous is None:
        # On Windows, rename also rejects a file created after the check above.
        try:
            os.rename(export_path, target.path)
        except FileExistsError as error:
            raise ValueError("匯出期間已出現同名檔案，請重新選擇儲存名稱。") from error
    else:
        os.replace(export_path, target.path)
    return str(target.path)
