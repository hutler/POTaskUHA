// Original, deterministic pixel scenery for the Tide demo.
function drawCoast(c, evening) {
  const ctx = c.getContext('2d'),
    w = c.width,
    h = c.height
  const rect = (x, y, a, b, color) => {
    ctx.fillStyle = color
    ctx.fillRect(Math.floor(x), Math.floor(y), Math.ceil(a), Math.ceil(b))
  }
  let seed = 831
  function rand() {
    seed = (seed * 16807) % 2147483647
    return seed / 2147483647
  }
  const sky = evening
    ? ['#676598', '#ab7da2', '#f09787', '#ffb177', '#ffce8b']
    : ['#639fc1', '#7fbcd0', '#a0d4d7', '#efdda9', '#ffe0ac']
  const sea = evening
    ? ['#c07985', '#955d80', '#60527a', '#3e4268']
    : ['#599da7', '#3a8699', '#297485', '#245677']
  const y = Math.floor(h * 0.62),
    x = Math.floor(w * 0.66)
  sky.forEach((v, i) => rect(0, (i * y) / 5, w, y / 5 + 1, v))
  for (let i = 0; i < 50; i++)
    rect(rand() * w, rand() * y * 0.7 + 5, rand() * 28, rand() * 3, evening ? '#ffbf994f' : '#ffefcc52')
  for (let i = -12; i <= 12; i++) {
    const r = Math.sqrt(160 - i * i)
    rect(x - r, y - 16 + i, 2 * r, 1, '#fff0bc')
  }
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < w; j += 2) {
      const high =
        (1 + Math.sin(j / 16 + i * 9) * 0.45 + Math.cos(j / 5 + i * 4) * 0.21 + rand() * 0.1) *
        Math.min(1, Math.abs(j - x) / 62)
      const top = y - high * (25 - 6 * i) + 2 * i
      rect(
        j,
        top,
        2,
        y - top + 1,
        (evening ? ['#c07883', '#925677', '#60426b'] : ['#88a4aa', '#638799', '#3b6b85'])[i],
      )
    }
  }
  sea.forEach((v, i) => rect(0, y + (i * (h - y)) / 4, w, (h - y) / 4 + 1, v))
  for (let i = 0; i < 220; i++) {
    const a = rand() * w,
      b = y + rand() * (h - y)
    rect(a, b, rand() * 12, 1, Math.abs(a - x) < rand() * 19 + 4 ? '#ffe3a2' : '#fff4c537')
  }
  const dark = evening ? '#25263f' : '#153950',
    mid = evening ? '#48385c' : '#205369'
  for (let i = 0; i < w; i += 2) {
    let u = i / w,
      top = h - Math.max(0, 0.41 - u, 0.88 * u - 0.69) * h * 1.52 - 2 * Math.sin(i / 4) - rand() * 3
    if (top < h - 5) {
      rect(i, top, 2, h, mid)
      rect(i, top + 4 + rand() * 9, 2, h, dark)
      if (rand() < 0.23) {
        const a = rand() * 18 + 6
        for (let l = 0; l < a; l += 2) rect(i - l / 6, top - a + l, l / 3 + 1, 2, dark)
      }
    }
  }
  const lx = Math.floor(w * 0.226),
    ly = y - 33
  for (let i = 0; i < 35; i++) {
    const r = 3 + Math.floor(i / 14)
    rect(lx - r, ly + i, 2 * r + 1, 1, i > 9 && i < 16 ? '#dd5b49' : '#ffe6b7')
    rect(lx - r, ly + i, r, 1, i > 9 && i < 16 ? '#a53f4b' : '#ac8690')
  }
  rect(lx - 5, ly - 3, 11, 4, dark)
  rect(lx - 3, ly - 9, 7, 6, dark)
  rect(lx - 1, ly - 8, 4, 4, '#fff2a1')
  rect(lx - 4, ly - 10, 9, 2, dark)
  rect(lx - 2, ly - 12, 5, 2, dark)
  rect(lx, ly - 15, 1, 4, dark)
  rect(lx, ly + 21, 2, 4, mid)
  for (let j = -30; j < 35; j++) rect(lx + j, y - 4 + Math.floor(Math.abs(j) * 0.45), 1, h, dark)
  for (const [a, b] of [
    [0.42, 14],
    [0.46, 10],
    [0.8, 25],
  ]) {
    rect(w * a, b, 2, 1, dark)
    rect(w * a + 2, b + 1, 2, 1, dark)
    rect(w * a + 4, b, 2, 1, dark)
  }
}
drawCoast(document.getElementById('coast'), true)

function portrait(i) {
  const colors = [
    ['#ffd4ae', '#352d41', '#eb794b', '#b2d8e6'],
    ['#f9c99c', '#b84d39', '#5f5a99', '#f7ccb5'],
    ['#bd7957', '#33222f', '#388383', '#abdacb'],
    ['#f8c79e', '#e7a149', '#5172a3', '#d6cef4'],
    ['#efae88', '#393047', '#eac047', '#9cc7dd'],
    ['#fcd2a4', '#72503c', '#4f8294', '#f3d9ae'],
  ][i]
  const c = document.createElement('canvas'),
    ctx = c.getContext('2d')
  c.width = c.height = 20
  const box = (x, y, a, b, v) => {
    ctx.fillStyle = v
    ctx.fillRect(x, y, a, b)
  }
  const [skin, hair, shirt, bg] = colors
  box(0, 0, 20, 20, bg)
  box(5, 3, 10, 10, hair)
  box(7, 2, 6, 2, hair)
  box(4, 5, 12, i === 1 || i === 4 ? 12 : 6, hair)
  box(4, 17, 12, 3, shirt)
  box(6, 16, 8, 2, shirt)
  box(8, 13, 4, 4, skin)
  box(6, 7, 8, 7, skin)
  box(7, 13, 6, 2, skin)
  box(5, 10, 10, 2, skin)
  box(i % 2 ? 6 : 9, 6, 5, 2, hair)
  box(6, 5, i === 2 ? 1 : 3, 2, skin)
  box(7, 9, 1, 2, '#262038')
  box(12, 9, 1, 2, '#262038')
  box(9, 12, 2, 1, '#ad624f')
  if (i === 2 || i === 5) {
    box(6, 12, 2, 2, hair)
    box(12, 12, 2, 2, hair)
    box(7, 14, 6, 1, hair)
  }
  if (i === 0 || i === 3) {
    box(5, 8, 10, 1, hair)
    box(6, 11, 3, 1, hair)
    box(11, 11, 3, 1, hair)
  }
  return c.toDataURL()
}
