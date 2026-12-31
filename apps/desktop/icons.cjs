const path = require('node:path')

function desktopIcons(directory, platform = process.platform) {
  const extension = platform === 'win32' ? '.ico' : '.png'
  return {
    light: path.join(directory, platform + '-light' + extension),
    dark: path.join(directory, platform + '-dark' + extension),
  }
}

module.exports = { desktopIcons }
