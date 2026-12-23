// Keep fences and inline code verbatim. Only translate complete, simple math
// spans whose operators and exponents can be represented by Unicode glyphs.
function math(source) {
    const symbols = {alpha:"α",beta:"β",gamma:"γ",delta:"δ",theta:"θ",lambda:"λ",mu:"μ",pi:"π",sigma:"σ",omega:"ω",sum:"∑",prod:"∏",infty:"∞",times:"×",cdot:"·",div:"÷",le:"≤",ge:"≥",neq:"≠",to:"→",pm:"±",int:"∫"}
    const plain = "0123456789+-"
    const upper = "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻", lower = "₀₁₂₃₄₅₆₇₈₉₊₋"
    return source.replace(/(\$\$?)([^$\n]{1,500})\1/g,(span,delimiter,body)=>{
        if (!/[\\^_=]/.test(body)) return span
        const result = body.replace(/\\([a-z]+)/g,(token,name)=>Object.hasOwnProperty.call(symbols,name)?symbols[name]:token)
            .replace(/\\frac\{([^{}]+)\}\{([^{}]+)\}/g,"($1)⁄($2)")
            .replace(/\\sqrt\{([^{}]+)\}/g,"√($1)")
            .replace(/([_^])(?:\{([0-9+-]+)\}|([0-9]))/g,(_,sign,n,digit)=>Array.from(n||digit,c=>(sign==="^"?upper:lower)[plain.indexOf(c)]).join(""))
        return /[\\{}^_]/.test(result) ? span : result
    })
}
function render(source,folds) {
    if (!source || (!source.includes("$") && !Object.keys(folds).length)) return source
    let fence = null, index = -1
    return source.split("\n").map(line=>{
        const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)
        if (fence) {
            if (marker && marker[1].startsWith(fence) && !line.trim().slice(marker[1].length).trim()) { fence=null;return line }
            return folds[index] ? null : line
        }
        if (marker) { fence=marker[1];index++;return line+(folds[index]?"\n…":"") }
        return line.split(/(`+[^`]*`+)/).map((s,i)=>i%2?s:math(s)).join("")
    }).filter(line=>line!==null).join("\n")
}
function filename(header,language) {
    const explicit = /(?:^|\s)(?:file(?:name)?=)?["']?([\w./-]+\.[a-zA-Z0-9]+)["']?(?:\s|$)/.exec(header)
    return explicit ? explicit[1].split("/").pop() : "snippet."+(/^[a-z0-9]{1,10}$/i.test(language)?language:"txt")
}
function counts(diff) {
    let added=0,removed=0
    for (const line of diff.split("\n")) {
        if (line.startsWith("+") && !line.startsWith("+++ ")) added++
        if (line.startsWith("-") && !line.startsWith("--- ")) removed++
    }
    return "+"+added+"  −"+removed
}
// Bounded, local Mermaid flowchart subset. Other diagrams stay readable as source.
function diagram(source) {
    if (!/^\s*(flowchart|graph)\s+(TD|TB|LR)\b/.test(source)) return null
    const nodes=[],edges=[],ids=new Map()
    for (const line of source.split(/[;\n]/).slice(1)) {
        if (!line.trim()) continue
        let previous=-1
        for (const part of line.split("-->")) {
            const m=/^\s*([\w-]+)(?:\[([^\]]+)\])?\s*$/.exec(part)
            if (!m || nodes.length>=64) return null
            if (!ids.has(m[1])) {
                ids.set(m[1],nodes.length)
                const col=previous<0?0:nodes[previous].col+1
                nodes.push({label:m[2]||m[1],state:m[1],col,row:nodes.filter(n=>n.col===col).length})
            }
            const current=ids.get(m[1])
            if (previous>=0) {
                if (nodes[current].col<=nodes[previous].col) return null
                edges.push([previous,current])
            }
            previous=current
        }
    }
    return edges.length ? {nodes,edges} : null
}
