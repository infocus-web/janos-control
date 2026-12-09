$origen  = 'D:\Book Guadalupe\Book'
$destino = 'D:\Book Guadalupe\SELECCION'
$grupos = [ordered]@{
  'ALBUM' = @(62,75,92,97,103,105,112,118,164,168,189,238,268,274,278,288,320,331,369,382,383,386,426,441,474,479,485,515,535,538)
  'MURAL' = @(105,333,426)
}
if (-not (Test-Path -LiteralPath $origen)) { Write-Host "No existe la carpeta $origen"; Read-Host 'Enter para salir'; exit }
$fotos = Get-ChildItem -LiteralPath $origen -File | Where-Object { $_.Extension -match '^\.(jpe?g|png)$' }
foreach ($g in $grupos.Keys) {
  $dir = Join-Path $destino $g
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $faltan = @()
  foreach ($n in $grupos[$g]) {
    $hits = $fotos | Where-Object { $m = [regex]::Matches($_.BaseName,'\d+'); $m.Count -gt 0 -and [int]$m[$m.Count-1].Value -eq $n }
    if ($hits) { $hits | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $dir -Force } }
    else { $faltan += $n }
  }
  Write-Host "$g : $($grupos[$g].Count - $faltan.Count) de $($grupos[$g].Count) copiadas"
  if ($faltan) { Write-Host "   NO ENCONTRADAS: $($faltan -join ', ')" }
}
Write-Host ""; Write-Host "Listo. Quedaron en $destino"
Start-Process explorer.exe $destino
Read-Host 'Enter para salir'
