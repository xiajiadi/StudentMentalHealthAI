import eslint from '@eslint/js'
import tseslint from '@typescript-eslint/eslint-plugin'
import tsParser from '@typescript-eslint/parser'
import vue from 'eslint-plugin-vue'
import vueParser from 'vue-eslint-parser'

export default [
  {
    ignores: ['dist/**', 'node_modules/**', 'reports/artifacts/**', 'src/api/generated/**', 'scripts/start-teacher-preview.mjs'],
  },
  eslint.configs.recommended,
  ...vue.configs['flat/recommended'],
  {
    files: ['**/*.{ts,vue}'],
    languageOptions: {
      parser: vueParser,
      globals: {
        document: 'readonly',
        crypto: 'readonly',
        fetch: 'readonly',
        getComputedStyle: 'readonly',
        FocusEvent: 'readonly',
        HTMLDetailsElement: 'readonly',
        HTMLElement: 'readonly',
        Element: 'readonly',
        MediaQueryList: 'readonly',
        MouseEvent: 'readonly',
        Node: 'readonly',
        PointerEvent: 'readonly',
        process: 'readonly',
        RequestInit: 'readonly',
        Response: 'readonly',
        ResizeObserver: 'readonly',
        structuredClone: 'readonly',
        URLSearchParams: 'readonly',
        window: 'readonly',
      },
      parserOptions: {
        parser: tsParser,
        ecmaVersion: 'latest',
        sourceType: 'module',
        extraFileExtensions: ['.vue'],
      },
    },
    plugins: {
      '@typescript-eslint': tseslint,
    },
    rules: {
      'vue/multi-word-component-names': 'off',
      'vue/no-v-html': 'error',
      'vue/require-default-prop': 'off',
      'vue/attributes-order': 'off',
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': 'error',
      'vue/html-self-closing': 'off',
      'vue/max-attributes-per-line': 'off',
      'vue/singleline-html-element-content-newline': 'off',
    },
  },
]
