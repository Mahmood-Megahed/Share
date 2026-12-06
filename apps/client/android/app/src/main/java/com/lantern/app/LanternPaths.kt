package com.lantern.app

import java.text.Normalizer
import java.util.Locale

object LanternPaths {
    fun relativePath(value: String): String {
        val path = Normalizer.normalize(value, Normalizer.Form.NFC)
        require(Charsets.UTF_8.newEncoder().canEncode(value) && path.isNotEmpty() && path.length <= 4096 && path.toByteArray(Charsets.UTF_8).size <= 1024) { "Unsafe relative path" }
        require(path.none { Character.isISOControl(it) || it in "\\:<>\"|?*" || it.code in setOf(0x061c, 0x200e, 0x200f, 0x2044, 0x2215, 0x29f8, 0xff0f, 0xff3c) || it.code in 0x202a..0x202e || it.code in 0x2066..0x2069 }) { "Unsafe relative path" }
        val parts = path.split('/')
        require(parts.size <= 32) { "Path depth exceeds limit" }
        for (part in parts) {
            require(part.isNotEmpty() && part != "." && part != ".." && !part.endsWith('.') && !part.endsWith(' ') && part.length <= 180 && part.toByteArray(Charsets.UTF_8).size <= 255) { "Unsafe path component" }
            val stem = part.substringBefore('.').trimEnd(' ').uppercase(Locale.ROOT)
            require(!stem.matches(Regex("CON|PRN|AUX|NUL|CLOCK\\$|CONIN\\$|CONOUT\\$|COM[1-9¹²³]|LPT[1-9¹²³]"))) { "Reserved path component" }
        }
        return path
    }
}
