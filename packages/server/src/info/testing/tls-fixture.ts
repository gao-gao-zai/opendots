// SPDX-License-Identifier: GPL-3.0-or-later
// 测试用的自签证书（EC P-256，CN=fetch.test，SAN：fetch.test、other.test，有效期 100 年，CA:TRUE）。
// 只给本机起的 HTTPS 测试服务器用，测试里通过 ca 选项信任它；和任何真实主机都无关。
// 注意：
// - 下面的私钥和证书是测试专用的，特意随源码公开，只在本仓库的测试里用；
// - 它们不是任何真实系统、服务或账户的凭据，泄露了也没有东西要换；
// - 不要在测试以外信任这张证书（不要装进系统或浏览器的信任库，也不要拿它给真实服务签名）：私钥人人可见。
export const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBpDCCAUqgAwIBAgIUBlOVEVnstHLPPi4Er8tvyU9UAnEwCgYIKoZIzj0EAwIw
FTETMBEGA1UEAwwKZmV0Y2gudGVzdDAgFw0yNjExMTYwMjU0MjRaGA8yMTI2MTAy
MzAyNTQyNFowFTETMBEGA1UEAwwKZmV0Y2gudGVzdDBZMBMGByqGSM49AgEGCCqG
SM49AwEHA0IABGVK2ob2IouISvbr+qKJgJQIx0aZwfPPEEKJz9hlwejQRbkAm3/Z
VWeyki+2eF8ySKGh2xo8Oir4TAIIOFzm9CSjdjB0MB0GA1UdDgQWBBQHIsd2qm1F
a2ANk8Cn8h8/bsJx8jAfBgNVHSMEGDAWgBQHIsd2qm1Fa2ANk8Cn8h8/bsJx8jAh
BgNVHREEGjAYggpmZXRjaC50ZXN0ggpvdGhlci50ZXN0MA8GA1UdEwEB/wQFMAMB
Af8wCgYIKoZIzj0EAwIDSAAwRQIgEhz3QylWMSYhkpVCz1BVanfWO70I8XZVPfmA
10cPrtYCIQCVUe2BVP+rR8NGuYLUdwySPSablIOZlN4N71ZIcM6RcA==
-----END CERTIFICATE-----
`;

export const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg2yj0s51HLGuWnkY3
sdr4U8dhJefZydZO4JfmkDD1UXyhRANCAARlStqG9iKLiEr26/qiiYCUCMdGmcHz
zxBCic/YZcHo0EW5AJt/2VVnspIvtnhfMkihodsaPDoq+EwCCDhc5vQk
-----END PRIVATE KEY-----
`;
