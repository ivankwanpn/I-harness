import { modelDirectory, selectModel, localFailure } from '@ih-neo/local-session'
import { sameModel } from './model-choice.mjs'
const reject = (code, message) => {
  throw localFailure(code, message)
}
const unavailable = () => reject('MODEL_CHOICE_UNAVAILABLE', '原本選擇的模型已無法使用，請重新選擇。')

export function desktopModels(ws, config, launchChoice = null, incompleteLaunch = false) {
  let directoryRequest
  let revision = 0
  let listedLaunch = false
  async function readDirectory() {
    // A named launch may supply an unlisted model. Once listed, a rename must
    // not bring its old ID back through modelDirectory's launch fallback.
    const named = launchChoice?.profile
    let menu = await modelDirectory(ws.load, named ? null : launchChoice)
    if (named && !listedLaunch) {
      listedLaunch = menu.choices.some((c) => sameModel(c, launchChoice))
      if (!listedLaunch) menu = await modelDirectory(ws.load, launchChoice)
    }
    const { choices, preferred } = menu
    if (launchChoice)
      return { choices, preferred: choices.some((c) => sameModel(c, launchChoice)) ? launchChoice : null }
    return { choices, preferred: incompleteLaunch ? null : preferred }
  }
  function directory(refresh = false) {
    if (!directoryRequest || refresh) {
      const current = readDirectory()
      directoryRequest = current
      void current.catch(() => {
        if (directoryRequest === current) directoryRequest = undefined
      })
    }
    return directoryRequest
  }
  async function selectedClient(selection, requireImages = false) {
    const before = revision
    let choice = selection ?? launchChoice
    const direct = choice?.profile === null && sameModel(choice, launchChoice)
    // Menu reads share a cache. Binding a shared profile (including a reviewer)
    // must consult the local catalog even before another host's notice arrives.
    if (!direct || requireImages || choice.reasoningEffort !== undefined) {
      const { choices, preferred } = await directory(!direct)
      choice ??= preferred
      if (!choice) reject('MODEL_NOT_CONFIGURED', '請先在工作台選擇模型。')
      const route = choices.find((c) => sameModel(c, choice))
      if (!route || before !== revision) unavailable()
      if (requireImages && !route.imageInput)
        reject('IMAGE_INPUT_UNSUPPORTED', '此模型未宣告圖片輸入。請更換模型或移除圖片。')
      if (choice.reasoningEffort !== undefined && !route.reasoningEfforts.includes(choice.reasoningEffort))
        reject('REASONING_EFFORT_UNAVAILABLE', '此協議未宣告所選的思考強度。')
    }
    const client = await selectModel(ws.load, {
      profile: choice.profile ?? undefined,
      model: choice.model,
      reasoningEffort: choice.reasoningEffort,
      maxOutputTokens: config.maxOutputTokens,
    })
    if (!direct && before !== revision) unavailable()
    return client
  }
  return {
    directory,
    selectedClient,
    invalidate() {
      revision++
      directoryRequest = undefined
    },
  }
}
