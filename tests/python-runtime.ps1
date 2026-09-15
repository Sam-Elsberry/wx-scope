function Resolve-PythonInvocation {
  param(
    [string]$PythonPath = '',
    [string[]]$PythonArguments = @(),
    [scriptblock]$FindCommand = {
      param($Name)
      Get-Command -Name $Name -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1
    }
  )

  $requested = $PythonPath.Trim()
  if ($requested) {
    # Keep compatibility with the launcher's documented spelling without
    # treating an arbitrary executable path containing spaces as a command
    # line. Every other explicit value remains one literal executable path.
    if ($requested -match '^(?i:py(?:\.exe)?)\s+-3$') {
      return [pscustomobject]@{
        Executable = ($requested -replace '\s+-3$', '')
        Arguments = @('-3') + @($PythonArguments)
      }
    }
    return [pscustomobject]@{
      Executable = $PythonPath
      Arguments = @($PythonArguments)
    }
  }

  foreach ($candidate in @(
    [pscustomobject]@{ Name = 'python'; Arguments = @() },
    [pscustomobject]@{ Name = 'py'; Arguments = @('-3') }
  )) {
    $command = & $FindCommand $candidate.Name
    if ($null -eq $command) { continue }
    $source = if ($command.PSObject.Properties['Source']) {
      $command.Source
    } elseif ($command.PSObject.Properties['Path']) {
      $command.Path
    } else {
      [string]$command
    }
    if ($source) {
      return [pscustomobject]@{
        Executable = $source
        Arguments = @($candidate.Arguments) + @($PythonArguments)
      }
    }
  }

  throw 'Python 3 was not found. Install python or the Windows py launcher, or pass -PythonPath.'
}
