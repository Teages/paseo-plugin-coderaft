import antfu from '@antfu/eslint-config'

export default antfu({
  react: true,
  gitignore: { recursive: true },
}, {
  files: ['tests/**'],
  rules: {
    // Tests run on Node's built-in runner (`node --test`); vitest is not a
    // dependency of this plugin.
    'test/no-import-node-test': 'off',
  },
})
