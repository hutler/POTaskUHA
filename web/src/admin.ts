function adminPage(id = currentPage) {
  return id === 'imports' || id === 'extensions'
}
function ownerWrite() {
  if (project?.role !== 'owner' || !writable())
    throw new Error('Для этой операции нужны права владельца активного проекта.')
}
function clearAdmin() {
  jira = emptyJira()
  installedExtensions = []
  extensionPreview = null
}
async function utfFile(file: File, max: number) {
  if (file.size === 0) throw new Error('Файл пуст.')
  if (file.size > max)
    throw new Error('Файл превышает лимит · ' + (max / 1024).toLocaleString('ru-RU') + ' КиБ.')
  const bytes = await file.arrayBuffer()
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new Error('Выберите файл в кодировке UTF-8.')
  }
}
function adminRefresh() {
  renderApp()
  window.scrollTo(0, 0)
}
