import { copyFile, readFile, writeFile } from 'node:fs/promises'
await copyFile('src/index.html', 'dist/index.html')
const styles = await Promise.all(['style', 'demo', 'onboarding'].map(name => readFile('src/' + name + '.css', 'utf8')))
await writeFile('dist/style.css', styles.join('\n'))
