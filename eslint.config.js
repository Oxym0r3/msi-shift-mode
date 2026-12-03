// SPDX-License-Identifier: GPL-2.0-or-later
// ESLint configuration for a GNOME Shell extension (GJS, ES modules).
import js from '@eslint/js';
import globals from 'globals';

export default [
    {
        ignores: ['node_modules/'],
    },
    js.configs.recommended,
    {
        files: ['msi-shift-mode@anonewk/**/*.js'],
        languageOptions: {
            ecmaVersion: 'latest',
            sourceType: 'module',
            // Globals provided by GJS and GNOME Shell, not by a browser or Node.
            globals: {
                global: 'readonly',
                log: 'readonly',
                logError: 'readonly',
                print: 'readonly',
                printerr: 'readonly',
                console: 'readonly',
                TextEncoder: 'readonly',
                TextDecoder: 'readonly',
            },
        },
        rules: {
            'no-unused-vars': ['error', {args: 'none'}],
            'prefer-const': 'error',
            'no-var': 'error',
            eqeqeq: ['error', 'always'],
            'require-await': 'error',
            'no-promise-executor-return': 'error',
        },
    },
    {
        files: ['eslint.config.js'],
        languageOptions: {
            sourceType: 'module',
            globals: globals.node,
        },
    },
];
