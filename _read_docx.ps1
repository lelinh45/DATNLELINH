Add-Type -AssemblyName System.IO.Compression.FileSystem
$z = [System.IO.Compression.ZipFile]::OpenRead('D:\NCKH26\Thu-muc-lon\blockchain-data-integrity\_nangcap.docx')
$e = $z.Entries | Where-Object { $_.FullName -eq 'word/document.xml' }
$r = New-Object System.IO.StreamReader($e.Open())
$x = $r.ReadToEnd()
$r.Close(); $z.Dispose()
$txt = $x -replace '</w:p>', "`n" -replace '<w:tab/>', "`t" -replace '<[^>]+>', ''
$txt | Out-File -Encoding utf8 'D:\NCKH26\Thu-muc-lon\blockchain-data-integrity\_docx.txt'
Write-Output "done"
