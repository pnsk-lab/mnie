import { afterEach, describe, expect, test, vi } from 'vite-plus/test'
import type { SbiSession } from '../types'
import { createMethodsFromSession } from './index'

const createSession = (): SbiSession =>
  ({
    mtsBaseUrl: 'https://mts.example.test',
    mainSite: {
      baseUrl: 'https://main.example.test',
      etGatePath: '/ETGate/',
      auth: {
        baseUrl: 'https://main.example.test',
        assetsUrl: 'https://assets.example.test/',
        cookieHeader: 'login_info=main-cookie',
        cookies: [
          {
            name: 'login_info',
            value: 'main-cookie',
            domain: 'main.example.test',
            path: '/',
            hostOnly: true,
            secure: true,
          },
        ],
        authenticatedAt: new Date().toISOString(),
      },
    },
    profile: {
      session: {
        sessionId: 'TESTSESSIONID000000000000001',
        loginType: 'passkey',
        resultCode: '000000',
      },
    },
  }) as unknown as SbiSession

const briskLink =
  'https://main.example.test/ETGate/?OutSide=on&amp;_ControlID=WPLETsmR001Control&amp;_PageID=WPLETsmR001Sdtl12&amp;_DataStoreID=DSWPLETsmR001Control&amp;sw_page=WNS001&amp;sw_param1=domestic&amp;sw_param2=priceboard&amp;sw_param3=brisk&amp;sw_param4=redirect&amp;getFlg=on'
const zenitaBaseUrl = 'https://zenita.brisk.example.test'

interface CapturedRequest {
  url: string
  method: string
  cookie: string | null
  body: string
}

const stubBriskFetch = (domesticHtml?: string) => {
  const requests: CapturedRequest[] = []
  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input))
    const headers = new Headers(init?.headers)
    requests.push({
      url: url.toString(),
      method: init?.method ?? 'GET',
      cookie: headers.get('cookie'),
      body: String(init?.body ?? ''),
    })

    if (
      url.hostname === 'main.example.test' &&
      url.pathname === '/ETGate/' &&
      url.searchParams.get('sw_param2') === 'top'
    ) {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://domestic.example.test/marble/domestic/top.do' },
      })
    }
    if (url.hostname === 'domestic.example.test' && url.pathname === '/marble/domestic/top.do') {
      return new Response(
        domesticHtml ?? `<html><body><a href="${briskLink}">BRiSK</a></body></html>`,
        { status: 200 },
      )
    }
    if (
      url.hostname === 'main.example.test' &&
      url.pathname === '/ETGate/' &&
      url.searchParams.get('sw_param3') === 'brisk'
    ) {
      return new Response(null, {
        status: 302,
        headers: {
          location: 'https://domestic.example.test/marble/domestic/priceboard/brisk/redirect.do',
        },
      })
    }
    if (
      url.hostname === 'domestic.example.test' &&
      url.pathname === '/marble/domestic/priceboard/brisk/redirect.do'
    ) {
      return new Response(
        `<html><body><form id="briskForm" method="POST" action="https://brisk.example.test/auth/v2"><input type="hidden" name="data" value="encrypted-handoff" /></form></body></html>`,
        { status: 200 },
      )
    }
    if (url.hostname === 'brisk.example.test' && url.pathname === '/auth/v2') {
      return new Response(null, {
        status: 302,
        headers: {
          location: '/',
          'set-cookie': 'brisk_session=session-value; Domain=brisk.example.test; Path=/; Secure',
        },
      })
    }
    if (url.hostname === 'brisk.example.test' && url.pathname === '/') {
      return new Response('<html><head><title>BRiSK</title></head></html>', { status: 200 })
    }
    if (url.hostname === 'brisk.example.test' && url.pathname === '/parameters.js') {
      const encoded = Buffer.from(zenitaBaseUrl).toString('base64')
      return new Response(`window.zenitaOrigin = atob('${encoded}');`, { status: 200 })
    }
    throw new Error(`unexpected fetch: ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  return { fetchMock, requests }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('session.brisk.establish', () => {
  test('follows the domestic stock BRiSK link and establishes a cached BRiSK session', async () => {
    const { fetchMock, requests } = stubBriskFetch()
    const methods = createMethodsFromSession(createSession())

    const brisk = await methods.session.brisk.establish()

    expect(brisk.baseUrl).toBe('https://brisk.example.test')
    expect(brisk.zenitaBaseUrl).toBe(zenitaBaseUrl)
    expect(brisk.cookieHeader).toContain('brisk_session=session-value')
    expect(brisk.cookies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'brisk_session',
          value: 'session-value',
          domain: 'brisk.example.test',
          hostOnly: false,
        }),
      ]),
    )

    const authPost = requests.find(
      (request) => request.url === 'https://brisk.example.test/auth/v2',
    )
    expect(authPost?.method).toBe('POST')
    expect(authPost?.body).toBe('data=encrypted-handoff')
    const briskAppRequest = requests.find(
      (request) => request.url === 'https://brisk.example.test/',
    )
    expect(briskAppRequest?.cookie).toContain('brisk_session=session-value')

    const requestCount = fetchMock.mock.calls.length
    await expect(methods.session.brisk.establish()).resolves.toBe(brisk)
    expect(fetchMock.mock.calls.length).toBe(requestCount)
  })

  test('throws when the domestic stock page does not contain the BRiSK route', async () => {
    stubBriskFetch('<html><body>no brisk link</body></html>')
    const methods = createMethodsFromSession(createSession())

    await expect(methods.session.brisk.establish()).rejects.toThrow(
      'domestic stock page did not include a BRiSK link',
    )
  })
})
