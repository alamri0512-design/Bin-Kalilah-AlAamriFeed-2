import globals from 'globals';

export default [
  { ignores: ['dist/**', '.dist*/**', 'release-review/**', 'artifacts/**', 'node_modules/**'] },
  {
    files: ['**/*.{js,mjs,jsx}'],
    languageOptions: { ecmaVersion:'latest', sourceType:'module', globals:{...globals.node}, parserOptions:{ecmaFeatures:{jsx:true}} },
    rules: {
      'no-undef':'error', 'no-unreachable':'error', 'no-dupe-keys':'error',
      'no-dupe-args':'error', 'no-duplicate-case':'error', 'no-func-assign':'error',
      'no-invalid-regexp':'error', 'no-unexpected-multiline':'error',
      'no-constant-condition':['error',{checkLoops:false}], 'valid-typeof':'error',
      'no-eval':'error', 'no-implied-eval':'error', 'no-new-func':'error',
    },
  },
  { files:['src/**/*.{js,mjs,jsx}'], languageOptions:{globals:{...globals.browser}} },
];
