# @ih-neo/ui-language

A synchronous, read-only catalog for Traditional Chinese, Simplified Chinese and English. It does not read system preferences, use the network, load React or modify model requests. A host chooses a language per view and stores that choice separately from any conversation.

```js
import { languages, languageFrom, label, message } from '@ih-neo/ui-language'

const language = languageFrom('zh-CN')
const picker = languages.map(({id,label}) => ({value:id,title:label}))
label(language, '介面語言') // 界面语言
message(language, '{file}', {file:'README.md'})
```

Only pass interface text written by the application. Never use message contents, file names or arbitrary responses as lookup keys. Insert values once via named placeholders. An unknown preference selects Traditional Chinese. Unknown labels keep their source text. Each JSON entry uses the Traditional Chinese label as the key and provides Simplified Chinese followed by English. Keep spacing significant for sentence fragments. Prefer complete, parameterized messages for new features.
