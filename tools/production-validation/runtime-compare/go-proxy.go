package main

import (
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"sync"
)

type buffers struct{ pool sync.Pool }

func (b *buffers) Get() []byte {
	if value := b.pool.Get(); value != nil {
		return value.([]byte)
	}
	return make([]byte, 32*1024)
}

func (b *buffers) Put(value []byte) { b.pool.Put(value) }

func main() {
	upstream, err := url.Parse("http://127.0.0.2:19083")
	if err != nil {
		log.Fatal(err)
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.MaxIdleConnsPerHost = 128
	transport.DisableCompression = true
	proxy := &httputil.ReverseProxy{Transport: transport, BufferPool: &buffers{}, Rewrite: func(req *httputil.ProxyRequest) {
		req.SetURL(upstream)
	}}
	log.Fatal(http.ListenAndServe("127.0.0.1:19085", proxy))
}
