import * as monaco from 'monaco-editor'
import { loader } from '@monaco-editor/react'
import EditorWorker from 'monaco-editor/editor/editor.worker?worker'
import JsonWorker from 'monaco-editor/languages/features/json/json.worker?worker'
import CssWorker from 'monaco-editor/languages/features/css/css.worker?worker'
import HtmlWorker from 'monaco-editor/languages/features/html/html.worker?worker'
import TsWorker from 'monaco-editor/languages/features/typescript/ts.worker?worker'
import { registerFallbackSymbols } from './symbols'

self.MonacoEnvironment = {
  getWorker(_id: string, label: string) {
    if (label === 'json') return new JsonWorker()
    if (label === 'css' || label === 'scss' || label === 'less') return new CssWorker()
    if (label === 'html' || label === 'handlebars' || label === 'razor') return new HtmlWorker()
    if (label === 'typescript' || label === 'javascript') return new TsWorker()
    return new EditorWorker()
  }
}

// We only want to *view and edit* files, not type-check a whole project we can't see.
monaco.typescript.typescriptDefaults.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: false })
monaco.typescript.javascriptDefaults.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: false })
monaco.typescript.typescriptDefaults.setCompilerOptions({
  jsx: monaco.typescript.JsxEmit.Preserve,
  target: monaco.typescript.ScriptTarget.ESNext,
  allowNonTsExtensions: true
})

monaco.editor.defineTheme('studio-dark', {
  base: 'vs-dark',
  inherit: true,
  rules: [
    // syntax colours: the terminal's pastels (termTheme in terminals.ts)
    { token: 'comment', foreground: '818793', fontStyle: 'italic' },
    { token: 'keyword', foreground: 'b5a2ce' },
    { token: 'string', foreground: 'a6bd91' },
    { token: 'number', foreground: 'd8be87' },
    { token: 'type', foreground: '8cbdc3' },
    { token: 'type.identifier', foreground: '8cbdc3' },
    { token: 'function', foreground: '96b2d7' },
    { token: 'variable', foreground: 'd2d4d9' },
    { token: 'tag', foreground: 'dc8c95' },
    { token: 'attribute.name', foreground: 'd8be87' },
    { token: 'delimiter', foreground: '98999b' }
  ],
  colors: {
    // the editor surface is --bg-2 in styles.css
    'editor.background': '#17191d',
    'editor.foreground': '#d2d4d9',
    'editorLineNumber.foreground': '#55575c',
    'editorLineNumber.activeForeground': '#b4b6bb',
    'editor.lineHighlightBackground': '#1e2024',
    'editor.lineHighlightBorder': '#00000000',
    'editor.selectionBackground': '#96b2d740',
    'editor.inactiveSelectionBackground': '#96b2d722',
    'editorCursor.foreground': '#96b2d7',
    'editorIndentGuide.background1': '#24262a',
    'editorIndentGuide.activeBackground1': '#3a3d44',
    'editorWhitespace.foreground': '#2c2e31',
    'editorGutter.background': '#17191d',
    'editorWidget.background': '#1e2024',
    'editorWidget.border': '#2c2e31',
    'editorSuggestWidget.background': '#1e2024',
    'editorSuggestWidget.selectedBackground': '#2c2e31',
    'editorHoverWidget.background': '#1e2024',
    'scrollbarSlider.background': '#ffffff14',
    'scrollbarSlider.hoverBackground': '#ffffff24',
    'scrollbarSlider.activeBackground': '#ffffff30',
    'minimap.background': '#17191d',
    'diffEditor.insertedTextBackground': '#2ea04333',
    'diffEditor.removedTextBackground': '#f8514933',
    'diffEditor.insertedLineBackground': '#2ea0431a',
    'diffEditor.removedLineBackground': '#f851491a',
    'diffEditor.diagonalFill': '#ffffff08',
    'editorOverviewRuler.border': '#00000000'
  }
})

monaco.editor.defineTheme('studio-light', {
  base: 'vs',
  inherit: true,
  rules: [
    // syntax colours: the light terminal's (termThemeLight in terminals.ts)
    { token: 'comment', foreground: '7b7e87', fontStyle: 'italic' },
    { token: 'keyword', foreground: '7a45c8' },
    { token: 'string', foreground: '1a7f37' },
    { token: 'number', foreground: '8f5d00' },
    { token: 'type', foreground: '0f6f74' },
    { token: 'type.identifier', foreground: '0f6f74' },
    { token: 'function', foreground: '1f62d0' },
    { token: 'variable', foreground: '1b1e25' },
    { token: 'tag', foreground: 'c62a2a' },
    { token: 'attribute.name', foreground: '8f5d00' },
    { token: 'delimiter', foreground: '646b78' }
  ],
  colors: {
    'editor.background': '#ffffff',
    'editor.foreground': '#1b1e25',
    'editorLineNumber.foreground': '#c0c4cc',
    'editorLineNumber.activeForeground': '#646b78',
    'editor.lineHighlightBackground': '#f3f4f6',
    'editor.lineHighlightBorder': '#00000000',
    'editor.selectionBackground': '#2c64c438',
    'editor.inactiveSelectionBackground': '#2c64c41f',
    'editorCursor.foreground': '#2c64c4',
    'editorIndentGuide.background1': '#eceef1',
    'editorIndentGuide.activeBackground1': '#d5d8de',
    'editorGutter.background': '#ffffff',
    'editorWidget.background': '#ffffff',
    'editorWidget.border': '#dfe2e7',
    'editorSuggestWidget.background': '#ffffff',
    'editorSuggestWidget.selectedBackground': '#e6e8ec',
    'editorHoverWidget.background': '#ffffff',
    'scrollbarSlider.background': '#00000018',
    'scrollbarSlider.hoverBackground': '#00000028',
    'scrollbarSlider.activeBackground': '#00000034',
    'minimap.background': '#ffffff',
    'diffEditor.insertedTextBackground': '#2f8a4e2e',
    'diffEditor.removedTextBackground': '#c53a322e',
    'diffEditor.insertedLineBackground': '#2f8a4e14',
    'diffEditor.removedLineBackground': '#c53a3214',
    'diffEditor.diagonalFill': '#1f1e1d0a',
    'editorOverviewRuler.border': '#00000000'
  }
})

loader.config({ monaco })
registerFallbackSymbols(monaco)

const extMap = new Map<string, string>()
const nameMap = new Map<string, string>()
/** File extensions / names → language; run again after editor extensions register languages (the first one to claim an extension keeps it). */
export function indexLanguages(): void {
  for (const lang of monaco.languages.getLanguages()) {
    for (const ext of lang.extensions ?? []) if (!extMap.has(ext.toLowerCase())) extMap.set(ext.toLowerCase(), lang.id)
    for (const n of lang.filenames ?? []) if (!nameMap.has(n.toLowerCase())) nameMap.set(n.toLowerCase(), lang.id)
  }
}
indexLanguages()

export function languageFor(path: string): string {
  const name = path.split(/[\\/]/).pop()?.toLowerCase() ?? ''
  if (name === 'dockerfile') return 'dockerfile'
  if (nameMap.has(name)) return nameMap.get(name)!
  const dot = name.lastIndexOf('.')
  if (dot < 0) return 'plaintext'
  return extMap.get(name.slice(dot)) ?? 'plaintext'
}

export const editorOptions: monaco.editor.IStandaloneEditorConstructionOptions = {
  fontFamily: '"JetBrains Mono", "Cascadia Code", Consolas, monospace',
  fontSize: 12,
  lineHeight: 18,
  fontLigatures: true,
  minimap: { enabled: true, scale: 1, renderCharacters: false, showSlider: 'mouseover' },
  smoothScrolling: true,
  cursorSmoothCaretAnimation: 'on',
  cursorBlinking: 'smooth',
  renderLineHighlight: 'all',
  scrollBeyondLastLine: false,
  padding: { top: 14, bottom: 14 },
  bracketPairColorization: { enabled: true },
  guides: { bracketPairs: 'active', indentation: true },
  stickyScroll: { enabled: true },
  automaticLayout: true,
  scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10, useShadows: false },
  overviewRulerBorder: false,
  renderWhitespace: 'selection',
  tabSize: 2
}

export { monaco }
