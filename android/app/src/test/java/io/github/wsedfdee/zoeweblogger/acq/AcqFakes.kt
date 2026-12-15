package io.github.wsedfdee.zoeweblogger.acq

import org.json.JSONObject
import java.io.File

/** Fake time: only moves when told to (or when the code under test sleeps). */
class FakeClock(var wallMs: Long = 1_700_000_000_000, var monoNs: Long = 5_000_000_000) : AcqClock {
    val sleeps = mutableListOf<Long>()
    /** Extra time that passes during the next sleep (a CPU suspend). */
    var suspendOnNextSleepMs = 0L
    override fun stamp() = Stamp(wallMs, monoNs)
    override fun sleepMs(ms: Long) { sleeps += ms; advance(ms + suspendOnNextSleepMs); suspendOnNextSleepMs = 0 }
    fun advance(ms: Long) { wallMs += ms; monoNs += ms * 1_000_000 }
    fun advanceTo(monoMs: Long) { if (monoMs > monoNs / 1_000_000) advance(monoMs - monoNs / 1_000_000) }
}

fun fixture(name: String): JSONObject {
    val dir = System.getProperty("zoeweb.fixtures") ?: error("system property zoeweb.fixtures not set")
    return JSONObject(File(dir, name).readText())
}

/**
 * Replays a transcript: every written line must be the next scripted one; its
 * reply chunks arrive [chunkDelayMs] apart, on the fake clock, while the driver
 * awaits. A new send or a clear drops chunks still on their way.
 */
class ScriptLink(private val steps: List<Pair<String, List<String>>>, private val clock: FakeClock, private val chunkDelayMs: Long = 5) : ElmLink {
    val written = mutableListOf<String>()
    val sentAt = mutableListOf<Stamp>()
    private var i = 0
    private val buf = StringBuilder()
    private val pending = ArrayDeque<String>()
    private var lastArrival: Stamp? = null
    var cancelled = false

    override fun send(line: String): Stamp {
        if (cancelled) throw LinkCancelledException()
        written += line
        val step = steps.getOrNull(i++) ?: throw AssertionError("unexpected extra line \"$line\" (written: $written)")
        if (step.first != line) throw AssertionError("line ${i - 1}: expected \"${step.first}\", got \"$line\"")
        clock.advance(1)
        buf.setLength(0)
        pending.clear()
        pending.addAll(step.second)
        return clock.stamp().also { sentAt += it }
    }

    override fun await(timeoutMs: Long, test: (String) -> Boolean): Reply {
        if (cancelled) throw LinkCancelledException()
        val deadline = clock.monoNs / 1_000_000 + timeoutMs
        while (pending.isNotEmpty()) {
            if (clock.monoNs / 1_000_000 + chunkDelayMs > deadline) break
            clock.advance(chunkDelayMs)
            buf.append(pending.removeFirst())
            lastArrival = clock.stamp()
            if (test(buf.toString())) return Reply(take(), true, lastArrival!!)
        }
        clock.advanceTo(deadline)
        return Reply(take(), false, clock.stamp())
    }

    override fun clear() { buf.setLength(0); pending.clear() }

    private fun take() = buf.toString().also { buf.setLength(0) }

    val allConsumed get() = i == steps.size
}

/**
 * Answers like an adapter by rule (for loop tests): AT → OK, atma → one frame,
 * a request frame → a positive single-frame answer (or NO DATA for [noData]).
 */
class RuleLink(private val clock: FakeClock, private val replyDelayMs: Long = 20) : ElmLink {
    val written = mutableListOf<Pair<Long, String>>()
    var noData = setOf<String>()
    var loseLinkAtWrite: Int? = null
    var onAwait: () -> Unit = {}
    @Volatile var cancelled = false
    private var reply = ""

    override fun send(line: String): Stamp {
        if (cancelled) throw LinkCancelledException()
        if (loseLinkAtWrite == written.size) throw LinkLostException("detached (fake)")
        written += clock.monoNs / 1_000_000 to line
        clock.advance(1)
        reply = when {
            line.isEmpty() -> "\r>"
            line == "atma" -> "1122334455667788\r"
            line.startsWith("at") -> "OK\r\r>"
            line in noData -> "NO DATA\r\r>"
            else -> {
                val req = line.substring(2)
                val pos = JobPlan.positiveResponse(req) + "aa"
                "0" + (pos.length / 2).toString(16) + pos + "\r\r>"
            }
        }
        return clock.stamp()
    }

    override fun await(timeoutMs: Long, test: (String) -> Boolean): Reply {
        onAwait()
        if (cancelled) throw LinkCancelledException()
        val r = reply
        reply = ""
        return if (r.isNotEmpty() && test(r)) {
            clock.advance(replyDelayMs); Reply(r, true, clock.stamp())
        } else {
            clock.advance(timeoutMs); Reply(r, false, clock.stamp())
        }
    }

    override fun clear() { reply = "" }

    val lines get() = written.map { it.second }
}
