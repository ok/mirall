// Chromium's accessibility tree (CDP Accessibility.getFullAXTree) in the shape agent-desktop reports a
// window in, so a scenario reads the same roles, names, values and states from either driver.

const ROLES = {
  textbox: 'textfield',
  searchbox: 'textfield',
  spinbutton: 'textfield',
  StaticText: 'statictext',
  menuitemradio: 'menuitem',
  menuitemcheckbox: 'menuitem',
  radio: 'radiobutton',
  DisclosureTriangle: 'button',
  img: 'image',
  generic: 'group',
  region: 'group',
  RootWebArea: 'webarea',
}

const ACTIONABLE = new Set([
  'button', 'textfield', 'checkbox', 'switch', 'radiobutton', 'combobox', 'link', 'menuitem', 'tab', 'slider', 'option', 'listbox',
])

// macOS exposes nothing inside these, so what one contains reaches a screen reader only through its
// name and description. Reading it here would pass a scenario on text VoiceOver never says.
const LEAVES = new Set(['button', 'combobox', 'textfield', 'checkbox', 'radiobutton', 'image', 'progressbar', 'slider'])

function roleOf(node, props) {
  const role = ROLES[node.role?.value] ?? node.role?.value
  if (role !== 'button') return role
  if (props.hasPopup && props.hasPopup !== 'false') return 'combobox'
  return props.pressed == null ? role : 'checkbox'
}

const TOGGLE_VALUES = { true: '1', false: '0', mixed: '2' }

function valueOf(node, props, role) {
  const toggled = props.checked ?? props.pressed
  if (toggled != null) return TOGGLE_VALUES[String(toggled)]
  if (node.value?.value != null) return String(node.value.value)
  return role === 'statictext' ? node.name?.value ?? '' : ''
}

// `interactive` keeps only the nodes a ref action can target, as agent-desktop's -i does.
export function toWindowTree(nodes, { interactive = false } = {}) {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]))
  const seen = new Set()
  const walk = (node, siblings) => {
    if (!node || seen.has(node.nodeId)) return
    seen.add(node.nodeId)
    const props = Object.fromEntries((node.properties ?? []).map((p) => [p.name, p.value?.value]))
    const role = roleOf(node, props)
    const actionable = ACTIONABLE.has(role)
    let children = siblings
    if (!node.ignored && role !== 'InlineTextBox' && (actionable || !interactive)) {
      children = []
      siblings.push({
        role,
        name: node.name?.value ?? '',
        description: node.description?.value ?? '',
        value: valueOf(node, props, role),
        states: ['disabled', 'expanded'].filter((state) => props[state] === true),
        ref_id: actionable ? String(node.backendDOMNodeId) : null,
        children,
      })
      if (LEAVES.has(role)) return
    }
    for (const id of node.childIds ?? []) walk(byId.get(id), children)
  }
  const children = []
  walk(nodes[0], children)
  return { role: 'window', children }
}
