# Disposable two-window native Edit fixture for the external-editor acceptance.
# Run: powershell.exe -STA -NoProfile -ExecutionPolicy Bypass -File scripts/computer-use-external-editor-fixture.ps1
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$screen = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$width = [Math]::Min(520, [Math]::Max(360, [int](($screen.Width - 60) / 2)))
$height = [Math]::Min(260, [Math]::Max(200, [int]($screen.Height / 3)))
$top = [Math]::Max(30, [int](($screen.Height - $height) / 3))

function New-FixtureWindow([string]$title, [string]$body, [int]$left, [bool]$target) {
  $form = New-Object System.Windows.Forms.Form
  $form.Text = $title
  $form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
  $form.Location = New-Object System.Drawing.Point($left, $top)
  $form.Size = New-Object System.Drawing.Size($width, $height)
  $form.MinimizeBox = $false
  $form.MaximizeBox = $false
  $form.ShowInTaskbar = $true

  $editor = New-Object System.Windows.Forms.TextBox
  $editor.Multiline = $true
  $editor.AcceptsReturn = $true
  $editor.WordWrap = $false
  $editor.ScrollBars = [System.Windows.Forms.ScrollBars]::Vertical
  $editor.Dock = [System.Windows.Forms.DockStyle]::Fill
  $editor.Font = New-Object System.Drawing.Font('Segoe UI', 14)
  $editor.Text = $body
  $form.Controls.Add($editor)
  if ($target) {
    $form.Add_Shown({
      $editor.SelectionStart = 3 # Immediately after the hyphen in 左侧-右侧.
      $editor.SelectionLength = 0
      $editor.Focus() | Out-Null
    }.GetNewClosure())
  }
  return $form
}

$left = [int]($screen.Left + [Math]::Max(10, ($screen.Width - 2 * $width - 20) / 2))
$target = New-FixtureWindow 'Codey Computer Use - TARGET (Edit)' '左侧-右侧' $left $true
$comparison = New-FixtureWindow 'Codey Computer Use - COMPARISON (Edit)' '' ($left + $width + 20) $false
try {
  $target.Show()
  $comparison.Show()
  $target.Activate() | Out-Null
  [System.Windows.Forms.Application]::Run($target)
} finally {
  if ($target -and -not $target.IsDisposed) { $target.Dispose() }
  if ($comparison -and -not $comparison.IsDisposed) { $comparison.Dispose() }
}