// @vitest-environment node
/**
 * @see https://github.com/mswjs/interceptors/issues/893
 */
import http from 'node:http'
import { setImmediate } from 'node:timers/promises'
import { HttpRequestInterceptor } from '#/src/interceptors/http'

const interceptor = new HttpRequestInterceptor()

beforeAll(() => {
  interceptor.apply()
})

afterEach(() => {
  interceptor.removeAllListeners()
})

afterAll(() => {
  interceptor.dispose()
})

/**
 * A mocked response that sends its first chunk and stays open,
 * like a stream of server-sent events.
 */
function createOpenStreamResponse(): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('first chunk'))
      },
    }),
    {
      headers: { 'content-type': 'text/event-stream' },
    }
  )
}

it('emits "error" before "close" when a mocked socket is destroyed from a timer', async () => {
  interceptor.on('request', ({ controller }) => {
    controller.respondWith(createOpenStreamResponse())
  })

  const socketEvents: Array<string> = []
  const socketClosed = Promise.withResolvers<void>()

  const request = http.get('http://localhost/stream')
  request.on('error', () => {})
  request.on('response', (response) => {
    response.on('error', () => {})
    response.once('data', () => {
      const { socket } = response
      socket.on('error', () => socketEvents.push('error'))
      socket.on('close', () => {
        socketEvents.push('close')
        socketClosed.resolve()
      })

      /**
       * @note Destroy the socket outside of a microtask, as a client
       * aborting its request from a timer does. Once the timer returns,
       * Node.js runs the next tick queue before the microtask queue.
       */
      setTimeout(() => socket.destroy(new Error('Destroyed by the client')))
    })
  })

  await socketClosed.promise
  // Let the socket emit anything it has left after "close".
  await setImmediate()

  // A socket destroyed with an error emits "error" and then "close",
  // as "net.Socket" does.
  expect(socketEvents).toEqual(['error', 'close'])
})

it('does not throw when a fetch of a mocked response stream is aborted from a timer', async () => {
  interceptor.on('request', ({ controller }) => {
    controller.respondWith(createOpenStreamResponse())
  })

  const uncaughtExceptions: Array<unknown> = []
  const onUncaughtException = (error: unknown) => {
    uncaughtExceptions.push(error)
  }
  process.on('uncaughtException', onUncaughtException)
  onTestFinished(() => {
    process.off('uncaughtException', onUncaughtException)
  })

  const abortController = new AbortController()
  const response = await fetch('http://localhost/stream', {
    signal: abortController.signal,
  })
  const reader = response.body!.getReader()
  await reader.read()

  setTimeout(() => abortController.abort())
  const readError = await reader.read().then<Error>(
    () => expect.fail('must not read after the abort'),
    (error) => error
  )
  // Let the socket emit its events after the abort.
  await setImmediate()

  expect(readError.name).toBe('AbortError')
  /**
   * @note Undici reads a "close" that comes before the "error" as the end
   * of the response, and asserts that the request was not aborted.
   */
  expect(uncaughtExceptions).toEqual([])
})
