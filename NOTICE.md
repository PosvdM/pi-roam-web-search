# 第三方代码

`fetch/parser.js` 由 [htmlparser2](https://github.com/fb55/htmlparser2)（MIT）和 [entities](https://github.com/fb55/entities)（BSD-2-Clause）构建，文件头包含各自的版权声明和许可证全文。

`native/` 下的文件（`list.ts`、`adapter.ts`、`patience.ts` 和 `secrets.ts` 除外）和 `names.ts` 里的工具说明移植自 [pi-web-search](https://github.com/ttttmr/pi-web-search) 1.7.0，作者 ttttmr，并做了修改。该包在 `package.json` 和 README 里声明使用 MIT 许可证，没有附带许可证全文和版权行，这里补上全文：

```text
MIT License

Copyright (c) ttttmr

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
