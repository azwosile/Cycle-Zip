/**
 * Hardened independent verification command builders for Bash and PowerShell.
 * Uses strict single-quote escaping, relative path prefixes, and option terminators
 * compatible with Linux Info-ZIP unzip, macOS bsdunzip, GNU/BSD tar, 7z, and PowerShell 5.1/7+.
 */

function shQuote(str) {
  return `'${String(str).replace(/'/g, `'\\''`)}'`;
}

function psQuote(str) {
  return `'${String(str).replace(/'/g, `''`)}'`;
}

export function buildBashVerifyCommand(formatId, rings) {
  if (!rings || rings.length === 0) return '';
  const first = `./${rings[0].name}`;
  const lines = [
    '# 1. 记录入口压缩包的原始 SHA-256（macOS 可改用 shasum -a 256）',
    `sha256sum -- ${shQuote(first)}`,
    '',
    `# 2. 按环序连续解压 ${rings.length} 次（每层解压到独立目录）`,
  ];

  let curPath = first;
  rings.forEach((_, idx) => {
    const outDir = `step_${idx + 1}`;
    const nextName = rings[(idx + 1) % rings.length].name;
    if (formatId === 'zip-deflate') {
      // Place -d before -- for compatibility with both Linux Info-ZIP unzip and macOS bsdunzip
      lines.push(`unzip -q -o -d ${shQuote(outDir)} -- ${shQuote(curPath)}`);
    } else if (formatId === 'zip-deflate64' || formatId === 'zip-zstd') {
      lines.push(`7z x -y ${shQuote(`-o${outDir}`)} -- ${shQuote(curPath)}`);
    } else if (formatId === 'tar-gz') {
      lines.push(`mkdir -p -- ${shQuote(outDir)} && tar -xzf ${shQuote(curPath)} -C ${shQuote(outDir)}`);
    } else if (formatId === 'tar-zst') {
      lines.push(`mkdir -p -- ${shQuote(outDir)} && tar --zstd -xf ${shQuote(curPath)} -C ${shQuote(outDir)}`);
    }
    curPath = `${outDir}/${nextName}`;
  });

  lines.push('');
  lines.push('# 3. 对比最终解出的压缩包 SHA-256（应与第 1 步完全一致）');
  lines.push(`sha256sum -- ${shQuote(curPath)}`);
  return lines.join('\n');
}

export function buildPowerShellVerifyCommand(formatId, rings) {
  if (!rings || rings.length === 0) return '';
  const first = `.\\${rings[0].name}`;
  const lines = [
    '# 1. 记录入口压缩包的原始 SHA-256',
    `$h0 = (Get-FileHash -Algorithm SHA256 -LiteralPath ${psQuote(first)}).Hash`,
    `Write-Host "Entry SHA-256: $h0"`,
    '',
    `# 2. 按环序连续解压 ${rings.length} 次（每层解压到独立目录）`,
  ];

  let curPath = first;
  rings.forEach((_, idx) => {
    const outDir = `step_${idx + 1}`;
    const nextName = rings[(idx + 1) % rings.length].name;
    if (formatId === 'zip-deflate') {
      lines.push(
        `Expand-Archive -LiteralPath ${psQuote(curPath)} -DestinationPath ${psQuote(outDir)} -Force`
      );
    } else if (formatId === 'zip-deflate64' || formatId === 'zip-zstd') {
      lines.push(`7z x -y ${psQuote(`-o${outDir}`)} -- ${psQuote(curPath)}`);
    } else if (formatId === 'tar-gz') {
      lines.push(
        `New-Item -ItemType Directory -Force -Path ${psQuote(outDir)} | Out-Null; tar -xzf ${psQuote(curPath)} -C ${psQuote(outDir)}`
      );
    } else if (formatId === 'tar-zst') {
      lines.push(
        `New-Item -ItemType Directory -Force -Path ${psQuote(outDir)} | Out-Null; tar --zstd -xf ${psQuote(curPath)} -C ${psQuote(outDir)}`
      );
    }
    curPath = `${outDir}\\${nextName}`;
  });

  lines.push('');
  lines.push('# 3. 对比最终解出的压缩包 SHA-256');
  lines.push(`$hEnd = (Get-FileHash -Algorithm SHA256 -LiteralPath ${psQuote(curPath)}).Hash`);
  lines.push(`Write-Host "Final SHA-256: $hEnd"`);
  lines.push(`Write-Host "Closed loop match: $($h0 -eq $hEnd)"`);
  return lines.join('\n');
}

export function getVerifyHint(formatId, shell) {
  if (formatId === 'zip-zstd') {
    return '需要 7-Zip v24.05+（支持 ZIP Method 93 Zstd）。';
  }
  if (formatId === 'zip-deflate64') {
    return '需要 7-Zip 或 Info-ZIP unzip（macOS 自带归档工具不支持 Method 9）。';
  }
  if (formatId === 'tar-zst') {
    return shell === 'powershell'
      ? 'Windows 11 23H2+ 自带 tar 支持 --zstd；旧版系统可改用 7z。'
      : '需要支持 --zstd 的 tar 与 zstd 命令。';
  }
  return '所有文件名均已做单引号与路径前缀安全转义。';
}
