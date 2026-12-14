var mysql = require('mysql');


// var db = mysql.createConnection({
var db  = mysql.createPool({
    connectionLimit : Number(process.env.LIMIT_DB_MYSQL) || 10,
    host     : process.env.HOST_DB_MYSQL,
    port     : Number(process.env.PORT_DB_MYSQL) || 3306,
    user     : process.env.USER_DB_MYSQL,
    password : process.env.PASS_DB_MYSQL,
    database : 'egov',
    connectTimeout : 5000
});

db.queryAsync = function (sql, params = []) {
    return new Promise((resolve, reject) => {
        db.query(sql, params, (err, results) => {
            if (err) return reject(err);
            resolve(results);
        });
    });
};

db.getConnection((err)=>{
    if(err){
        console.log(err);
    }else{
        console.log('terkoneksi DATABASE EGOV');
    }
})


module.exports = db;